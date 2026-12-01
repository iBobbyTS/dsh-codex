import { describe, expect, it, vi } from 'vitest'
import { createAssistantMessageEventStream, normalizeContext } from '@earendil-works/pi-ai'
import type { Api, Message, Model, SimpleStreamOptions } from '@earendil-works/pi-ai'
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex'
import type { WebSocket } from 'undici'
import { withOpenAICodexFastMode } from '../src/adapter.ts'
import { FastModeRegistry } from '../src/fast-mode.ts'
import { OPENAI_CODEX_RESPONSES_URL, OpenAICodexResponseRuntime } from '../src/responses.ts'
import type { OpenAICodexResponseRuntimeOptions } from '../src/responses.ts'
import type { ReasoningSummary } from '../src/reasoning-summary.ts'
import { parseOpenAICodexModels } from '../src/model-catalog.ts'

function runtimeHarness(initialReuse: boolean, fetch?: typeof globalThis.fetch, runtimeOptions?: OpenAICodexResponseRuntimeOptions) {
  let received: SimpleStreamOptions | undefined
  let reasoningSummary: ReasoningSummary = 'auto'
  const base = openaiCodexProvider()
  const provider = {
    ...base,
    streamSimple: (_model, _context, options?: SimpleStreamOptions) => {
      received = options
      return createAssistantMessageEventStream()
    },
  } satisfies typeof base
  const runtime = new OpenAICodexResponseRuntime(() => ({
    reasoningSummary, useWebSocketContextReuse: initialReuse, useNativeCompaction: false,
  }), fetch, runtimeOptions)
  const wrapped = runtime.wrap(provider)
  const [fallbackModel] = base.getModels()
  if (fallbackModel === undefined) throw new Error('Codex provider has no test model')
  const model = base.getModels().find(candidate => candidate.id === 'gpt-5.6-sol') ?? fallbackModel
  const call = (sessionId: string, selectedModel: Model<Api> = model): SimpleStreamOptions => {
    wrapped.streamSimple(selectedModel, normalizeContext({ messages: [] }), { sessionId })
    if (received === undefined) throw new Error('Missing provider options')
    return received
  }
  return { runtime, model, call, setSummary: (summary: ReasoningSummary) => { reasoningSummary = summary } }
}

function requestInit(account = 'account-a'): RequestInit {
  return {
    method: 'POST', body: '{"store":false,"model":"gpt-5.6-sol","input":[]}',
    headers: { authorization: 'Bearer fake', 'chatgpt-account-id': account },
  }
}

describe('Codex Responses HTTP integration', () => {
  it('keeps the store:false payload unchanged for a model without reasoning', async () => {
    const harness = runtimeHarness(false)
    const model = { ...harness.model, reasoning: false }
    const options = harness.call('session-sse', model)
    const transformed = await options.onPayload?.({ store: false, input: [] }, model)
    expect(options.transport).toBe('sse')
    expect(transformed).toEqual({ store: false, input: [] })
  })

  it('applies each new summary choice to the next request of the same session', async () => {
    const harness = runtimeHarness(false)
    const payload = {
      reasoning: { effort: 'high', summary: 'auto' },
      include: ['reasoning.encrypted_content'],
      prompt_cache_key: 'session-sse',
    }
    const first = harness.call('session-sse')
    harness.setSummary('concise')
    expect(await first.onPayload?.(payload, harness.model)).toMatchObject({ reasoning: { summary: 'auto' } })

    for (const summary of ['concise', 'detailed', 'none'] as const) {
      harness.setSummary(summary)
      const options = harness.call('session-sse')
      expect(await options.onPayload?.(payload, harness.model)).toEqual({
        include: payload.include,
        prompt_cache_key: payload.prompt_cache_key,
        reasoning: summary === 'none' ? { effort: 'high' } : { effort: 'high', summary },
        ...summary === 'none' ? {} : { stream_options: { reasoning_summary_delivery: 'sequential_cutoff' } },
      })
    }
  })

  it('omits summary and its delivery option when the catalog disables the parameter', async () => {
    const harness = runtimeHarness(false)
    harness.setSummary('detailed')
    const [model] = parseOpenAICodexModels({ models: [{
      slug: 'gpt-5.6-sol', visibility: 'list', supports_reasoning_summary_parameter: false,
    }] })
    if (!model) throw new Error('Expected an eligible catalog model')
    const options = harness.call('session-sse', model)
    expect(await options.onPayload?.({
      reasoning: { effort: 'high', summary: 'auto' },
      stream_options: { reasoning_summary_delivery: 'sequential_cutoff' },
    }, model)).toEqual({ reasoning: { effort: 'high' } })
  })

  it('keeps Harness compaction calls off the conversation WebSocket chain', async () => {
    const connectWebSocket = vi.fn(() => { throw new Error('unexpected connection') })
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response())
    const harness = runtimeHarness(true, fetch, { connectWebSocket })
    const leaveCompaction = harness.runtime.enterCompaction('session-compact')
    const compaction = harness.call('session-compact')
    leaveCompaction()
    await compaction.fetch?.(OPENAI_CODEX_RESPONSES_URL, requestInit())
    expect(connectWebSocket).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('adds Lite input items only to a selected model and requests sequential summaries', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response())
    const harness = runtimeHarness(false, fetch, { usesResponsesLite: () => true })
    const opts = harness.call('session-lite')
    const body = await opts.onPayload?.({
      instructions: 'Guide the conversation.', input: [], tools: [{ type: 'function', name: 'read' }],
      reasoning: { effort: 'high', summary: 'auto' }, parallel_tool_calls: true,
    }, harness.model)
    expect(body).toMatchObject({
      input: [
        { type: 'additional_tools', role: 'developer', tools: [{ type: 'namespace', name: 'functions', tools: [{ type: 'function', name: 'read' }] }] },
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Guide the conversation.' }] },
      ],
      reasoning: { effort: 'high', summary: 'auto', context: 'all_turns' },
      stream_options: { reasoning_summary_delivery: 'sequential_cutoff' },
      parallel_tool_calls: false,
    })
    expect(body).not.toHaveProperty('tools')
    expect(body).not.toHaveProperty('instructions')
    await opts.fetch?.(OPENAI_CODEX_RESPONSES_URL, requestInit())
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get('x-openai-internal-codex-responses-lite')).toBe('true')
  })

  it('replays the first trusted SSE routing token only in its original turn and account', async () => {
    let turn = 'turn-1'
    const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => new Response(null, {
      headers: { 'x-codex-turn-state': new Headers(init?.headers).get('chatgpt-account-id') === 'account-a' ? 'state-a' : 'state-b' },
    }))
    const onResponseHeaders = vi.fn()
    const harness = runtimeHarness(false, fetch, { getTurnId: () => turn, onResponseHeaders })
    await harness.call('session-sse').fetch?.(OPENAI_CODEX_RESPONSES_URL, requestInit())
    await harness.call('session-sse').fetch?.(OPENAI_CODEX_RESPONSES_URL, requestInit())
    turn = 'turn-2'
    await harness.call('session-sse').fetch?.(OPENAI_CODEX_RESPONSES_URL, requestInit())
    await harness.call('session-sse').fetch?.(OPENAI_CODEX_RESPONSES_URL, requestInit('account-b'))
    expect(fetch.mock.calls.map(([, init]) => new Headers(init?.headers).get('x-codex-turn-state'))).toEqual([null, 'state-a', null, null])
    expect(onResponseHeaders.mock.calls.map(([, account]) => account)).toEqual(['account-a', 'account-a', 'account-a', 'account-b'])
    await harness.call('session-sse').fetch?.('https://example.com/backend-api/codex/responses', requestInit())
    expect(onResponseHeaders).toHaveBeenCalledTimes(4)
  })

  it('rejects a prepared transport from the previous OAuth account after reset', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response())
    const harness = runtimeHarness(false, fetch)
    const oldCall = harness.call('session-sse')
    harness.runtime.reset()
    await expect(oldCall.fetch?.(OPENAI_CODEX_RESPONSES_URL, requestInit())).rejects.toThrow('account changed')
    expect(fetch).not.toHaveBeenCalled()
    await harness.call('session-sse').fetch?.(OPENAI_CODEX_RESPONSES_URL, requestInit('account-b'))
    expect(fetch).toHaveBeenCalledOnce()
  })
})

function accessToken(): string {
  return `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({
    'https://api.openai.com/auth': { chatgpt_account_id: 'account-a' },
  })).toString('base64url')}.signature`
}

type WireObject = Record<string, unknown>

class FakeSocket extends EventTarget {
  readyState = 0
  binaryType = 'arraybuffer'
  readonly outgoing: WireObject[] = []

  constructor(private readonly respond: (payload: WireObject) => WireObject[]) {
    super()
    queueMicrotask(() => {
      this.readyState = 1
      this.dispatchEvent(new Event('open'))
    })
  }

  send(bytes: string): void {
    const payload = JSON.parse(bytes) as WireObject
    this.outgoing.push(payload)
    queueMicrotask(() => {
      for (const event of this.respond(payload)) {
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }))
      }
    })
  }

  close(): void {
    this.readyState = 3
    this.dispatchEvent(new Event('close'))
  }
}

const assistant = { type: 'message', id: 'msg_ws', role: 'assistant', content: [{ type: 'output_text', text: 'hello', annotations: [] }] }
const response = { id: 'resp_ws', status: 'completed', output: [assistant] }
const assistantEvents = [
  { type: 'response.created', response },
  { type: 'response.output_item.added', item: { ...assistant, content: [] }, output_index: 0 },
  { type: 'response.output_text.delta', delta: 'hello', output_index: 0, content_index: 0 },
  { type: 'response.output_item.done', item: assistant, output_index: 0 },
  { type: 'response.completed', response },
]

function socketHarness(respond: ConstructorParameters<typeof FakeSocket>[0]) {
  const sockets: FakeSocket[] = []
  const handshakeHeaders: Headers[] = []
  const fastMode = new FastModeRegistry()
  let turn = 'turn-a'
  const onResponseHeaders = vi.fn()
  const onWebSocketEvent = vi.fn()
  const fallback = vi.fn<typeof globalThis.fetch>(async () => new Response(assistantEvents.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')))
  const runtime = new OpenAICodexResponseRuntime(() => ({ reasoningSummary: 'auto', useWebSocketContextReuse: true, useNativeCompaction: false }), fallback, {
    getTurnId: () => turn,
    onResponseHeaders, onWebSocketEvent,
    connectWebSocket: (_url, headers, onUpgrade) => {
      handshakeHeaders.push(headers)
      const socket = new FakeSocket(respond)
      sockets.push(socket)
      onUpgrade(new Headers({ 'x-codex-primary-used-percent': '20' }))
      return socket as unknown as WebSocket
    },
  })
  const base = openaiCodexProvider()
  const provider = withOpenAICodexFastMode(runtime.wrap(base), fastMode)
  const model = {
    ...(base.getModels().find(item => item.id === 'gpt-5.6-sol') ?? base.getModels()[0]!),
    codex: { serviceTiers: ['priority'] },
  }
  const stream = (continuation: Message[] = []) => provider.streamSimple(model, normalizeContext({
    messages: [{ role: 'user', content: 'hi', timestamp: 1 }, ...continuation],
  }), { apiKey: accessToken(), sessionId: 'session-ws', maxRetries: 0 })
  return {
    runtime, sockets, handshakeHeaders, onResponseHeaders, onWebSocketEvent, fallback, stream,
    nextTurn: () => { turn = 'turn-b' },
    setFastMode: (enabled: boolean) => fastMode.set('session-ws', enabled),
    modelId: model.id,
  }
}

describe('Codex Responses WebSocket integration', () => {
  it('prewarms once and feeds the pi-ai parser without exposing warm-up frames', async () => {
    const quota = { type: 'codex.rate_limits', primary_rate_limit: { used_percent: 45 } }
    const harness = socketHarness(payload => payload['generate'] === false ? [
      { type: 'response.metadata', headers: { 'X-Codex-Turn-State': ['sticky'] } },
      quota,
      { type: 'response.completed', response: { id: 'resp_warm', status: 'completed', output: [] } },
    ] : assistantEvents)
    try {
      await expect(harness.stream().result()).resolves.toMatchObject({ content: [{ type: 'text', text: 'hello' }] })
      expect(harness.sockets[0]?.outgoing).toMatchObject([
        { type: 'response.create', generate: false, store: false },
        { type: 'response.create', previous_response_id: 'resp_warm', input: [], client_metadata: { 'x-codex-turn-state': 'sticky' } },
      ])
      expect(harness.onWebSocketEvent).toHaveBeenCalledWith(quota, 'account-a')
      expect(harness.onResponseHeaders).toHaveBeenCalledWith(expect.any(Headers), 'account-a')
      expect(harness.fallback).not.toHaveBeenCalled()
    } finally {
      harness.runtime.dispose()
    }
  })

  it('resends full context when the warm-up continuation is unavailable', async () => {
    const harness = socketHarness(payload => {
      if (payload['generate'] === false) return [{ type: 'response.completed', response: { id: 'resp_warm' } }]
      if (payload['previous_response_id'] !== undefined) return [{ type: 'error', code: 'previous_response_not_found' }]
      return assistantEvents
    })
    try {
      await expect(harness.stream().result()).resolves.toMatchObject({ stopReason: 'stop' })
      expect(harness.sockets[0]?.outgoing).toHaveLength(3)
      expect(harness.sockets[0]?.outgoing[2]).not.toHaveProperty('previous_response_id')
      expect(harness.fallback).not.toHaveBeenCalled()
    } finally {
      harness.runtime.dispose()
    }
  })

  it('reuses a valid continuation without carrying the previous turn routing token', async () => {
    const harness = socketHarness(payload => payload['generate'] === false ? [
      { type: 'response.metadata', headers: { 'x-codex-turn-state': 'old-turn' } },
      { type: 'response.completed', response: { id: 'resp_warm' } },
    ] : assistantEvents)
    try {
      const previous = await harness.stream().result()
      harness.nextTurn()
      await expect(harness.stream([previous, { role: 'user', content: 'next', timestamp: 2 }]).result()).resolves.toMatchObject({ stopReason: 'stop' })
      expect(harness.sockets).toHaveLength(1)
      expect(harness.sockets[0]?.outgoing[2]).toMatchObject({
        previous_response_id: 'resp_ws', input: [{ role: 'user', content: [{ type: 'input_text', text: 'next' }] }],
      })
      expect(harness.sockets[0]?.outgoing[2]).not.toHaveProperty('client_metadata')
    } finally {
      harness.runtime.dispose()
    }
  })

  it('falls back to SSE when WebSocket prewarm is refused', async () => {
    const harness = socketHarness(() => [{ type: 'error', code: 'unsupported' }])
    try {
      await expect(harness.stream().result()).resolves.toMatchObject({ stopReason: 'stop' })
      expect(harness.fallback).toHaveBeenCalledOnce()
      expect(harness.sockets[0]?.outgoing).toHaveLength(1)
      expect(new Headers(harness.fallback.mock.calls[0]?.[1]?.headers).get('x-codex-routing-hint'))
        .toBe(`model=${harness.modelId}`)
    } finally {
      harness.runtime.dispose()
    }
  })

  it('uses an advisory tier on the handshake and resends full input with the same cache key after switching', async () => {
    const harness = socketHarness(payload => payload['generate'] === false
      ? [{ type: 'response.completed', response: { id: 'resp_warm' } }]
      : assistantEvents)
    try {
      harness.setFastMode(true)
      const previous = await harness.stream().result()
      expect(harness.handshakeHeaders[0]?.get('x-codex-routing-hint')).toBe(`model=${harness.modelId};tier=priority`)
      expect(harness.sockets[0]?.outgoing).toMatchObject([
        { service_tier: 'priority', generate: false, prompt_cache_key: 'session-ws' },
        { service_tier: 'priority', previous_response_id: 'resp_warm', prompt_cache_key: 'session-ws' },
      ])

      harness.nextTurn()
      harness.setFastMode(false)
      await expect(harness.stream([previous, { role: 'user', content: 'next', timestamp: 2 }]).result())
        .resolves.toMatchObject({ stopReason: 'stop' })
      expect(harness.sockets).toHaveLength(1)
      const next = harness.sockets[0]?.outgoing[2]
      expect(next).toMatchObject({ prompt_cache_key: 'session-ws', input: expect.arrayContaining([
        { role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
      ]) })
      expect(next).not.toHaveProperty('previous_response_id')
      expect(next).not.toHaveProperty('service_tier')
    } finally {
      harness.runtime.dispose()
    }
  })
})
