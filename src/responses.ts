/** Codex Responses transport and native compaction. */

import {
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
} from '@earendil-works/pi-ai'
import { createHash, randomUUID } from 'node:crypto'
import type {
  AssistantMessage,
  AssistantMessageEventStream,
  Api,
  FetchFunction,
  Model,
  Provider,
  SimpleStreamOptions,
  TranscriptContext as PiContext,
  Usage,
} from '@earendil-works/pi-ai'
import {
  convertResponsesMessages,
  convertResponsesTools,
} from '@earendil-works/pi-ai/api/openai-responses-shared'
import type { Dispatcher } from 'undici'
import { CodexResponsesWebSocket, decodeCodexHeaders } from './responses-websocket.ts'
import type { ResponseApiPreferences } from './tool-policy.ts'
import { getOpenAICodexModelCapabilities } from './model-catalog.ts'
import type { ReasoningSummary } from './reasoning-summary.ts'

/** Responses endpoint used by the official Codex client, including V2 compaction. */
export const OPENAI_CODEX_RESPONSES_URL = 'https://chatgpt.com/backend-api/codex/responses'

const CODEX_TOOL_CALL_PROVIDERS = new Set(['openai', 'openai-codex', 'opencode'])
const COMPACTION_MARKER_OPEN = '<dsh-openai-codex-compaction-4f5cf1b7-v1>'
const COMPACTION_MARKER_CLOSE = '</dsh-openai-codex-compaction-4f5cf1b7-v1>'
const NO_SESSION = '<no-session>'
const TURN_STATE_HEADER = 'x-codex-turn-state'
const ROUTING_HINT_HEADER = 'x-codex-routing-hint'
const LITE_HEADER = 'x-openai-internal-codex-responses-lite'
const MAX_TURN_STATES = 512
const STARTUP_PREWARM_MS = 15_000

type JsonRecord = Record<string, unknown>

export interface OpenAICodexResponseRuntimeOptions {
  usesResponsesLite?: (modelId: string, model: Model<Api>) => boolean
  getTurnId?: (sessionId: string) => string | undefined
  getRetryScope?: (sessionId: string) => string | undefined
  transformPayload?: (payload: JsonRecord, modelId: string, nativeCompaction: boolean) => JsonRecord
  onResponseHeaders?: (headers: Headers, accountId: string) => void
  onWebSocketEvent?: (event: unknown, accountId: string) => void
  onModelsEtag?: (etag: string, accountId: string) => void
  getWebSocketDispatcher?: () => Dispatcher | undefined
  connectWebSocket?: ConstructorParameters<typeof CodexResponsesWebSocket>[0]
  refreshWebSocketAuth?: (access: string, account: string, signal?: AbortSignal) => Promise<string | undefined>
}

type SocketRequest = Parameters<CodexResponsesWebSocket['fetch']>[0]

interface TurnState {
  readonly turn: string
  readonly account: string
  token?: string
}

interface CompactResponse {
  readonly id?: string
  readonly output: readonly unknown[]
  readonly usage?: JsonRecord
}

const MAX_NATIVE_COMPACTION_RETRIES = 2

/** Whether an opaque value is a non-array record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function codexEndpoint(input: string | URL | Request): boolean {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  return url === OPENAI_CODEX_RESPONSES_URL
}

function codexModel(model: Model<Api>): boolean {
  const base = model.baseUrl.replace(/\/+$/u, '')
  return model.provider === 'openai-codex' && (
    base === 'https://chatgpt.com/backend-api' ||
    base === 'https://chatgpt.com/backend-api/codex' ||
    base === OPENAI_CODEX_RESPONSES_URL
  )
}

function routingHint(modelId: string, body?: JsonRecord): string {
  const slug = body?.['model']
  const model = typeof slug === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(slug) ? slug : modelId
  const tier = body?.['service_tier']
  return typeof tier === 'string' && /^[a-z][a-z0-9_-]*$/u.test(tier)
    ? `model=${model};tier=${tier}`
    : `model=${model}`
}

function contentId(prefix: string, value: unknown): string {
  return `${prefix}_${createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 40)}`
}

/** Add SDK function declarations to the default namespace used by Codex Lite. */
function liteTools(tools: readonly unknown[]): unknown[] {
  const result: unknown[] = []
  const functions: unknown[] = []
  let insertion: number | undefined
  let description = 'Functions exposed by the harness.'
  for (const tool of tools) {
    if (isRecord(tool) && (tool['type'] === 'function' || tool['type'] === 'custom')) {
      insertion ??= result.length
      functions.push(tool)
    } else if (isRecord(tool) && tool['type'] === 'namespace' && tool['name'] === 'functions' && Array.isArray(tool['tools'])) {
      insertion ??= result.length
      functions.push(...tool['tools'])
      if (typeof tool['description'] === 'string' && tool['description'].trim().length > 0) description = tool['description']
    } else {
      result.push(tool)
    }
  }
  if (insertion !== undefined && functions.length > 0) {
    result.splice(insertion, 0, { type: 'namespace', name: 'functions', description, tools: functions })
  }
  return result
}

function responsesPayload(
  payload: JsonRecord,
  lite: boolean,
  model: Model<Api>,
  summary: ReasoningSummary,
): JsonRecord {
  const { reasoning: originalReasoning, stream_options: originalStreamOptions, ...result } = payload
  const reasoning = isRecord(originalReasoning) ? { ...originalReasoning } : {}
  const streamOptions = isRecord(originalStreamOptions) ? { ...originalStreamOptions } : {}
  const supportsSummary = getOpenAICodexModelCapabilities(model).supportsReasoningSummary
  if (summary !== 'none' && model.reasoning && supportsSummary !== false
    && reasoning['effort'] !== 'none' && reasoning['effort'] !== 'off') {
    reasoning['summary'] = summary
    streamOptions['reasoning_summary_delivery'] ??= 'sequential_cutoff'
  } else {
    delete reasoning['summary']
    delete streamOptions['reasoning_summary_delivery']
  }
  if (Object.keys(reasoning).length > 0) result['reasoning'] = reasoning
  if (Object.keys(streamOptions).length > 0) result['stream_options'] = streamOptions
  if (!lite || !Array.isArray(result['input'])) return result
  const { tools, instructions, input, ...rest } = result
  const prefix: unknown[] = []
  if (Array.isArray(tools) && tools.length > 0) {
    const declarations = liteTools(tools)
    if (declarations.length > 0) prefix.push({
      type: 'additional_tools', id: contentId('at', declarations), role: 'developer', tools: declarations,
    })
  }
  if (typeof instructions === 'string' && instructions.length > 0) prefix.push({
    type: 'message', id: contentId('msg', instructions), role: 'developer',
    content: [{ type: 'input_text', text: instructions }],
  })
  return {
    ...rest,
    input: [...prefix, ...(input as unknown[])],
    reasoning: { ...reasoning, context: 'all_turns' },
    parallel_tool_calls: false,
  }
}

/** Read a finite non-negative number from an API usage object. */
function usageNumber(record: JsonRecord | undefined, key: string): number {
  const value = record?.[key]
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

/** Map Responses usage without assigning a price to subscription traffic. */
function compactUsage(raw: JsonRecord | undefined): Usage {
  if (raw === undefined) return emptyUsage()
  const inputDetails = isRecord(raw['input_tokens_details']) ? raw['input_tokens_details'] : undefined
  const outputDetails = isRecord(raw['output_tokens_details']) ? raw['output_tokens_details'] : undefined
  const inputTokens = usageNumber(raw, 'input_tokens')
  const cacheRead = usageNumber(inputDetails, 'cached_tokens')
  const cacheWrite = usageNumber(inputDetails, 'cache_write_tokens')
  const reasoning = usageNumber(outputDetails, 'reasoning_tokens')
  return {
    input: Math.max(0, inputTokens - cacheRead - cacheWrite),
    output: usageNumber(raw, 'output_tokens'),
    cacheRead,
    cacheWrite,
    reasoning,
    totalTokens: usageNumber(raw, 'total_tokens'),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

/** Extract the ChatGPT account id paired with a Codex OAuth access token. */
function accountIdFromToken(access: string): string {
  try {
    const parts = access.split('.')
    if (parts.length !== 3 || parts[1] === undefined) throw new Error('invalid JWT')
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as JsonRecord
    const auth = payload['https://api.openai.com/auth']
    if (!isRecord(auth)) throw new Error('missing auth claim')
    const accountId = auth['chatgpt_account_id']
    if (typeof accountId !== 'string' || accountId.length === 0) throw new Error('missing account id')
    return accountId
  } catch (error: unknown) {
    throw new Error('OpenAI Codex credential has no usable account id; sign in again', { cause: error })
  }
}

/** Validate and encode provider-native compact output inside a durable text checkpoint. */
function nativeCompactionMarker(output: readonly unknown[]): string {
  if (!output.some(item => isRecord(item) && item['type'] === 'compaction')) {
    throw new Error('OpenAI Codex compact response did not contain a compaction item')
  }
  return `${COMPACTION_MARKER_OPEN}${JSON.stringify(output)}${COMPACTION_MARKER_CLOSE}`
}

/** Decode one plugin-owned marker. User text without a complete valid marker is untouched. */
function markerOutput(text: string): readonly unknown[] | undefined {
  const start = text.indexOf(COMPACTION_MARKER_OPEN)
  if (start < 0) return undefined
  const payloadStart = start + COMPACTION_MARKER_OPEN.length
  const end = text.indexOf(COMPACTION_MARKER_CLOSE, payloadStart)
  if (end < 0) return undefined
  const parsed: unknown = JSON.parse(text.slice(payloadStart, end))
  if (!Array.isArray(parsed) || !parsed.some(item => isRecord(item) && item['type'] === 'compaction')) {
    throw new Error('OpenAI Codex native compaction checkpoint is malformed')
  }
  return parsed
}

/** Replace a framed Harness checkpoint with the native items it durably carries. */
export function expandNativeCompactionMarkers(input: readonly unknown[]): unknown[] {
  const expanded: unknown[] = []
  for (const item of input) {
    if (!isRecord(item) || item['role'] !== 'user' || !Array.isArray(item['content'])) {
      expanded.push(item)
      continue
    }
    let replacement: readonly unknown[] | undefined
    for (const content of item['content']) {
      if (!isRecord(content) || content['type'] !== 'input_text' || typeof content['text'] !== 'string') continue
      const decoded = markerOutput(content['text'])
      if (decoded !== undefined) {
        replacement = decoded
        break
      }
    }
    if (replacement === undefined) expanded.push(item)
    else expanded.push(...replacement)
  }
  return expanded
}

function sessionKey(sessionId: string | undefined): string {
  return sessionId ?? NO_SESSION
}

/** Emit a one-block pi-ai response containing the durable native checkpoint marker. */
function markerStream(model: Model<Api>, response: CompactResponse): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream()
  const text = nativeCompactionMarker(response.output)
  const partial: AssistantMessage = {
    role: 'assistant',
    content: [],
    api: 'openai-codex-responses',
    provider: model.provider,
    model: model.id,
    ...response.id === undefined ? {} : { responseId: response.id },
    usage: compactUsage(response.usage),
    stopReason: 'stop',
    timestamp: Date.now(),
  }
  queueMicrotask(() => {
    stream.push({ type: 'start', partial })
    partial.content.push({ type: 'text', text: '' })
    stream.push({ type: 'text_start', contentIndex: 0, partial })
    ;(partial.content[0] as { type: 'text'; text: string }).text = text
    stream.push({ type: 'text_delta', contentIndex: 0, delta: text, partial })
    stream.push({ type: 'text_end', contentIndex: 0, content: text, partial })
    stream.push({ type: 'done', reason: 'stop', message: partial })
  })
  return stream
}

function failedStream(model: Model<Api>, error: unknown, signal?: AbortSignal): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream()
  const aborted = signal?.aborted === true
  const failure: AssistantMessage = {
    role: 'assistant',
    content: [],
    api: 'openai-codex-responses',
    provider: model.provider,
    model: model.id,
    usage: emptyUsage(),
    stopReason: aborted ? 'aborted' : 'error',
    errorMessage: error instanceof Error ? error.message : String(error),
    timestamp: Date.now(),
  }
  queueMicrotask(() => {
    stream.push({ type: 'error', reason: aborted ? 'aborted' : 'error', error: failure })
  })
  return stream
}

function responseHeaders(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {}
  headers.forEach((value, key) => { result[key] = value })
  return result
}

function retryDelayMs(response: Response, attempt: number): number {
  const retryAfterMsHeader = response.headers.get('retry-after-ms')
  if (retryAfterMsHeader !== null) {
    const retryAfterMs = Number(retryAfterMsHeader)
    if (Number.isFinite(retryAfterMs) && retryAfterMs >= 0) return retryAfterMs
  }
  const retryAfter = response.headers.get('retry-after')
  if (retryAfter !== null) {
    const seconds = Number(retryAfter)
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000
    const date = Date.parse(retryAfter)
    if (!Number.isNaN(date)) return Math.max(0, date - Date.now())
  }
  return Math.min(4_000, 500 * 2 ** attempt)
}

function retryableStatus(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504
}

async function waitForRetry(delay: number, signal?: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    if (signal === undefined) {
      setTimeout(resolve, delay)
      return
    }
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const onAbort = (): void => {
      clearTimeout(timeout)
      reject(signal.reason)
    }
    const timeout = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, delay)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function requestSignal(signal: AbortSignal | undefined, timeoutMs: number | undefined): AbortSignal | undefined {
  if (timeoutMs === undefined || timeoutMs <= 0) return signal
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout])
}

async function waitForStartup(startup: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) return await startup
  signal.throwIfAborted()
  const interrupted = Promise.withResolvers<never>()
  const abort = (): void => interrupted.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  try {
    await Promise.race([startup, interrupted.promise])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

/** Parse the V2 compaction item from a normal Responses SSE stream. */
async function compactResponse(response: Response, retained: readonly unknown[]): Promise<CompactResponse> {
  if (response.body === null) throw new Error('OpenAI Codex compact response had no body')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let compaction: unknown
  let responseId: string | undefined
  let usage: JsonRecord | undefined
  let completed = false

  const consumeEvent = (raw: string): void => {
    const data = raw.split(/\r?\n/)
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart())
      .join('\n')
    if (data.length === 0 || data === '[DONE]') return
    const event: unknown = JSON.parse(data)
    if (!isRecord(event)) return
    if (event['type'] === 'response.output_item.done') {
      const item = event['item']
      if (isRecord(item) && item['type'] === 'compaction') {
        if (compaction !== undefined) throw new Error('OpenAI Codex compact response contained multiple compaction items')
        compaction = item
      }
      return
    }
    if (event['type'] === 'response.failed' || event['type'] === 'error') {
      throw new Error(`OpenAI Codex compact stream failed: ${JSON.stringify(event).slice(0, 1000)}`)
    }
    if (event['type'] !== 'response.completed' && event['type'] !== 'response.done') return
    const terminal = event['response']
    if (!isRecord(terminal)) throw new Error('OpenAI Codex compact stream returned a malformed terminal event')
    const id = terminal['id']
    if (id !== undefined && typeof id !== 'string') throw new Error('OpenAI Codex returned a malformed compact response id')
    responseId = id
    const rawUsage = terminal['usage']
    if (rawUsage !== undefined && !isRecord(rawUsage)) throw new Error('OpenAI Codex returned malformed compact usage')
    usage = rawUsage
    completed = true
  }

  try {
    while (true) {
      const { done, value } = await reader.read()
      buffer += decoder.decode(value, { stream: !done })
      let boundary = buffer.search(/\r?\n\r?\n/)
      while (boundary >= 0) {
        const match = /\r?\n\r?\n/.exec(buffer)
        if (match === null) break
        consumeEvent(buffer.slice(0, match.index))
        buffer = buffer.slice(match.index + match[0].length)
        boundary = buffer.search(/\r?\n\r?\n/)
      }
      if (done) break
    }
    if (buffer.trim().length > 0) consumeEvent(buffer)
  } catch (error: unknown) {
    void reader.cancel().catch(() => undefined)
    throw error
  } finally {
    reader.releaseLock()
  }
  if (!completed) throw new Error('OpenAI Codex compact stream ended before response.completed')
  if (compaction === undefined) throw new Error('OpenAI Codex compact response did not contain a compaction item')
  return {
    ...responseId === undefined ? {} : { id: responseId },
    output: [...retained, compaction],
    ...usage === undefined ? {} : { usage },
  }
}

/** Match Codex V2's durable-history shape: recent client messages plus the opaque item. */
function retainedCompactionInput(input: readonly unknown[]): unknown[] {
  return input.filter(item => isRecord(item) && (
    item['role'] === 'user' || item['role'] === 'developer' || item['role'] === 'system'
  ))
}

/** The startup baseline carries the finalized instructions and tools without a new user turn. */
function startupBody(request: RequestInit, body: unknown): RequestInit | undefined {
  if (!isRecord(body) || !Array.isArray(body['input'])) return undefined
  const input: unknown[] = []
  for (const item of body['input']) {
    if (!isRecord(item) || (item['type'] !== 'additional_tools' && item['role'] !== 'developer' && item['role'] !== 'system')) break
    input.push(item)
  }
  const headers = new Headers(request.headers)
  headers.delete('content-encoding')
  headers.delete('content-length')
  return { ...request, headers, body: JSON.stringify({ ...body, input }) }
}

/** Mutable request policy shared by the Harness adapter and its pi-ai provider. */
export class OpenAICodexResponseRuntime {
  private readonly compactionCalls = new Map<string, number>()
  private readonly turnStates = new Map<string, TurnState>()
  private readonly websocket: CodexResponsesWebSocket
  private readonly startups = new Map<string, Promise<void>>()
  private connectionGeneration = 0

  constructor(
    private readonly preferences: () => ResponseApiPreferences,
    private readonly requestFetch: FetchFunction = globalThis.fetch,
    private readonly runtimeOptions: OpenAICodexResponseRuntimeOptions = {},
  ) {
    this.websocket = new CodexResponsesWebSocket(runtimeOptions.connectWebSocket, runtimeOptions.getWebSocketDispatcher)
  }

  dispose(): void {
    this.connectionGeneration++
    this.websocket.dispose()
    this.turnStates.clear()
    this.startups.clear()
  }

  reset(): void {
    this.connectionGeneration++
    this.websocket.reset()
    this.turnStates.clear()
    this.startups.clear()
  }

  /** Open the known session route while Harness is still preparing its first step. */
  startSession(
    sessionId: string,
    model: string,
    resolveAccess: () => Promise<string | undefined>,
    signal?: AbortSignal,
    tier?: 'priority',
  ): void {
    if (this.startups.has(sessionId)) return
    const started = Promise.resolve().then(async () => {
      const access = await resolveAccess()
      if (this.startups.get(sessionId) !== started || signal?.aborted === true || access === undefined) return
      const account = accountIdFromToken(access)
      const headers = new Headers({
        authorization: `Bearer ${access}`,
        'chatgpt-account-id': account,
        originator: 'pi',
        'session-id': sessionId,
        'x-client-request-id': sessionId,
        [ROUTING_HINT_HEADER]: routingHint(model, tier === undefined ? undefined : { service_tier: tier }),
      })
      await this.websocket.prewarm({
        endpoint: OPENAI_CODEX_RESPONSES_URL,
        init: { headers, body: JSON.stringify({ model, store: false, input: [] }) },
        sessionId,
        ...signal === undefined ? {} : { signal },
        onUpgrade: received => this.observeHeaders(received, account, true),
        onEvent: event => this.observeSocketEvent(event, undefined, account),
        turnState: () => undefined,
      }, 'connect')
    }).catch(() => undefined)
    this.startups.set(sessionId, started)
  }

  endSession(sessionId: string): void {
    this.startups.delete(sessionId)
    this.turnStates.delete(sessionId)
    this.websocket.endSession(sessionId)
  }

  takeStreamRetry(sessionId: string, scope: string): boolean {
    return this.websocket.takeStreamRetry(sessionId, scope)
  }

  private ensureConnectionCurrent(generation: number): void {
    if (generation !== this.connectionGeneration) throw new Error('OpenAI Codex account changed before the model request was sent')
  }

  /** Mark one Harness stream call as compaction until its iterator closes. */
  enterCompaction(sessionId: string | undefined): () => void {
    const key = sessionKey(sessionId)
    this.compactionCalls.set(key, (this.compactionCalls.get(key) ?? 0) + 1)
    return () => {
      const remaining = (this.compactionCalls.get(key) ?? 1) - 1
      if (remaining <= 0) this.compactionCalls.delete(key)
      else this.compactionCalls.set(key, remaining)
    }
  }

  /** Add Codex-only request behavior without changing the provider catalog or OAuth flow. */
  wrap(provider: Provider): Provider {
    return {
      ...provider,
      streamSimple: (model, context, options) => this.streamSimple(provider, model, context, options),
    }
  }

  private streamSimple(
    provider: Provider,
    model: Model<Api>,
    context: PiContext,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream {
    const key = sessionKey(options?.sessionId)
    const compaction = (this.compactionCalls.get(key) ?? 0) > 0
    const preferences = this.preferences()
    if (compaction && preferences.useNativeCompaction) {
      return this.nativeCompactionStream(provider, model, context, preferences.reasoningSummary, options)
    }
    return this.standardStream(provider, model, context, options, preferences.reasoningSummary, !compaction)
  }

  private standardStream(
    provider: Provider,
    model: Model<Api>,
    context: PiContext,
    options: SimpleStreamOptions | undefined,
    reasoningSummary: ReasoningSummary,
    startupAllowed = true,
  ): AssistantMessageEventStream {
    const firstParty = codexModel(model)
    const lite = firstParty && this.runtimeOptions.usesResponsesLite?.(model.id, model) === true
    const sessionId = options?.sessionId
    const turnId = sessionId === undefined ? undefined : this.runtimeOptions.getTurnId?.(sessionId)
    const retryScope = sessionId === undefined ? undefined : this.runtimeOptions.getRetryScope?.(sessionId)
    const transport = options?.fetch ?? this.requestFetch
    const generation = this.connectionGeneration
    let hint = routingHint(model.id)
    let finalBody: unknown
    return provider.streamSimple(model, context, {
      ...options,
      transport: 'sse',
      fetch: async (input, init) => {
        this.ensureConnectionCurrent(generation)
        if (init === undefined || !codexEndpoint(input)) return await transport(input, init)
        const headers = new Headers(init.headers)
        if (firstParty) headers.set(ROUTING_HINT_HEADER, hint)
        const account = headers.get('chatgpt-account-id')
        const state = this.getTurnState(sessionId, turnId, account)
        if (state?.token !== undefined) headers.set(TURN_STATE_HEADER, state.token)
        if (lite) headers.set(LITE_HEADER, 'true')
        const request = { ...init, headers, redirect: 'error' as const }
        const observe = (received: Headers, websocket = false): void => {
          this.captureTurnState(state, received)
          this.observeHeaders(received, account, websocket)
        }
        if (firstParty) {
          const socketRequest: SocketRequest = {
            endpoint: OPENAI_CODEX_RESPONSES_URL,
            init: request,
            ...sessionId === undefined ? {} : { sessionId },
            ...retryScope === undefined ? {} : { retryScope },
            reuseContext: options?.cacheRetention !== 'none',
            ...options?.signal === undefined ? {} : { signal: options.signal },
            ...options?.websocketConnectTimeoutMs === undefined ? {} : { connectionTimeout: options.websocketConnectTimeoutMs },
            ...options?.timeoutMs === undefined ? {} : { idleTimeout: options.timeoutMs },
            onUpgrade: received => observe(received, true),
            onEvent: event => this.observeSocketEvent(event, state, account),
            turnState: () => state?.token,
          }
          const startup = !startupAllowed || sessionId === undefined ? undefined : this.startups.get(sessionId)
          if (startup !== undefined && sessionId !== undefined) {
            await waitForStartup(startup, options?.signal ?? request.signal ?? undefined)
            if (this.startups.get(sessionId) === startup) {
              this.startups.delete(sessionId)
              this.ensureConnectionCurrent(generation)
              const baseline = options?.cacheRetention === 'none' ? undefined : startupBody(request, finalBody)
              if (baseline !== undefined) {
                const timeout = AbortSignal.timeout(STARTUP_PREWARM_MS)
                const callerSignal = options?.signal ?? request.signal
                const signal = callerSignal == null ? timeout : AbortSignal.any([callerSignal, timeout])
                await this.websocket.prewarm({
                  ...socketRequest,
                  init: { ...baseline, signal },
                  signal,
                  onEvent: event => this.observeSocketEvent(event, undefined, account),
                  turnState: () => undefined,
                }, 'generate')
              }
            }
          }
          this.ensureConnectionCurrent(generation)
          const response = await this.fetchWebSocket(socketRequest, headers, account, generation)
          if (response !== undefined) return response
          this.ensureConnectionCurrent(generation)
          // A failed warm-up can still have established this turn's routing token.
          if (state?.token !== undefined) headers.set(TURN_STATE_HEADER, state.token)
        }
        const response = await transport(input, request)
        observe(response.headers)
        return response
      },
      onPayload: async (payload, payloadModel) => {
        if (!isRecord(payload)) throw new Error('OpenAI Codex generated a non-object Responses payload')
        const input = Array.isArray(payload['input']) ? expandNativeCompactionMarkers(payload['input']) : payload['input']
        const expanded = { ...payload, input }
        const custom = this.runtimeOptions.transformPayload?.(expanded, model.id, false) ?? expanded
        const transformed = firstParty ? responsesPayload(custom, lite, model, reasoningSummary) : custom
        const supplied = await options?.onPayload?.(transformed, payloadModel) ?? transformed
        if (!firstParty) return supplied
        if (!isRecord(supplied)) throw new Error('OpenAI Codex generated a non-object Responses payload')
        const body = { ...supplied, store: false }
        finalBody = body
        hint = routingHint(model.id, body)
        return body
      },
    })
  }

  private async fetchWebSocket(
    request: SocketRequest,
    headers: Headers,
    account: string | null,
    generation: number,
  ): Promise<Response | undefined> {
    const response = await this.websocket.fetch(request)
    const authorization = headers.get('authorization')
    if (response?.status !== 401 || account === null || authorization?.startsWith('Bearer ') !== true
      || this.runtimeOptions.refreshWebSocketAuth === undefined) return response

    const renewed = await this.runtimeOptions.refreshWebSocketAuth(authorization.slice(7), account, request.signal)
    this.ensureConnectionCurrent(generation)
    request.signal?.throwIfAborted()
    if (renewed === undefined || accountIdFromToken(renewed) !== account) return response
    await response.body?.cancel()
    headers.set('authorization', `Bearer ${renewed}`)
    return await this.websocket.fetch(request)
  }

  private observeSocketEvent(event: JsonRecord, state: TurnState | undefined, account: string | null): void {
    if (event['type'] === 'response.metadata') {
      this.captureTurnState(state, decodeCodexHeaders(event['headers']))
    } else if (event['type'] === 'codex.response.metadata') {
      this.observeModelsEtag(decodeCodexHeaders(event['headers']), account)
    } else if (event['type'] === 'codex.rate_limits' && account !== null) {
      try { this.runtimeOptions.onWebSocketEvent?.(event, account) } catch { /* Observation is best effort. */ }
    }
  }

  private getTurnState(session: string | undefined, turn: string | undefined, account: string | null): TurnState | undefined {
    if (session === undefined || turn === undefined || account === null || this.runtimeOptions.getTurnId?.(session) !== turn) return undefined
    let state = this.turnStates.get(session)
    if (state?.turn !== turn || state.account !== account) {
      state = { turn, account }
    }
    this.turnStates.delete(session)
    this.turnStates.set(session, state)
    if (this.turnStates.size > MAX_TURN_STATES) {
      const oldest = this.turnStates.keys().next().value
      if (oldest !== undefined) this.turnStates.delete(oldest)
    }
    return state
  }

  private captureTurnState(state: TurnState | undefined, headers: Headers): void {
    const token = headers.get(TURN_STATE_HEADER)
    if (state !== undefined && state.token === undefined && token !== null && token.length > 0 && token.length <= 8192) {
      state.token = token
    }
  }

  private observeHeaders(headers: Headers, account: string | null, websocket = false): void {
    if (account === null) return
    if (websocket) this.observeModelsEtag(headers, account)
    try { this.runtimeOptions.onResponseHeaders?.(headers, account) } catch { /* Observation is best effort. */ }
  }

  private observeModelsEtag(headers: Headers, account: string | null): void {
    const etag = headers.get('x-models-etag')
    if (account === null || etag === null || etag.length === 0 || etag.length > 1024) return
    try { this.runtimeOptions.onModelsEtag?.(etag, account) } catch { /* Observation is best effort. */ }
  }

  private nativeCompactionStream(
    provider: Provider,
    model: Model<Api>,
    context: PiContext,
    reasoningSummary: ReasoningSummary,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream {
    const target = createAssistantMessageEventStream()
    const generation = this.connectionGeneration
    void this.requestNativeCompaction(model, context, reasoningSummary, options).then(
      response => {
        const source = markerStream(model, response)
        void (async () => { for await (const event of source) target.push(event) })()
      },
      error => {
        const source = options?.signal?.aborted === true || generation !== this.connectionGeneration
          ? failedStream(model, error, options?.signal)
          : this.standardStream(provider, model, context, options, reasoningSummary, false)
        void (async () => { for await (const event of source) target.push(event) })()
      },
    )
    return target
  }

  private async requestNativeCompaction(
    model: Model<Api>,
    context: PiContext,
    reasoningSummary: ReasoningSummary,
    options?: SimpleStreamOptions,
  ): Promise<CompactResponse> {
    const generation = this.connectionGeneration
    const access = options?.apiKey
    if (access === undefined || access.length === 0) throw new Error('OpenAI Codex compact request has no OAuth token')
    const messages = context.messages.length === 0 ? [] : context.messages.slice(0, -1)
    const input = expandNativeCompactionMarkers(convertResponsesMessages(
      model,
      { ...context, messages },
      CODEX_TOOL_CALL_PROVIDERS,
      { includeSystemPrompt: false },
    ))
    const compat = model.compat as { supportsStrictMode?: boolean; supportsOpenAIGrammarTools?: boolean } | undefined
    const supportsStrictMode = compat?.supportsStrictMode ?? true
    const supportsOpenAIGrammarTools = compat?.supportsOpenAIGrammarTools ?? false
    const currentTools = getCurrentTools(messages)
    const tools = currentTools.length === 0
      ? undefined
      : convertResponsesTools(currentTools, {
          strict: null,
          supportsStrictMode,
          supportsOpenAIGrammarTools,
        })
    const mappedEffort = options?.reasoning === undefined
      ? undefined
      : model.thinkingLevelMap?.[options.reasoning] ?? options.reasoning
    const rawPayload = {
      model: model.id,
      store: false,
      stream: true,
      input: [...input, { type: 'compaction_trigger' }],
      instructions: getCurrentSystemPrompt(messages),
      ...tools === undefined ? {} : { tools },
      tool_choice: 'auto',
      parallel_tool_calls: true,
      include: ['reasoning.encrypted_content'],
      ...mappedEffort === undefined || mappedEffort === null
        ? {}
        : { reasoning: { effort: mappedEffort } },
      ...options?.sessionId === undefined || options.cacheRetention === 'none' ? {} : { prompt_cache_key: options.sessionId },
      text: { verbosity: 'low' },
    }
    const lite = codexModel(model) && this.runtimeOptions.usesResponsesLite?.(model.id, model) === true
    const transformed = this.runtimeOptions.transformPayload?.(rawPayload, model.id, true) ?? rawPayload
    const retained = retainedCompactionInput(Array.isArray(transformed['input']) ? transformed['input'] : input)
    let supplied: unknown = responsesPayload(transformed, lite, model, reasoningSummary)
    if (options?.onPayload !== undefined) {
      supplied = await options.onPayload(supplied, model) ?? supplied
    }
    if (!isRecord(supplied)) throw new Error('OpenAI Codex generated a non-object compact Responses payload')
    const body = { ...supplied, store: false }
    const headers = new Headers(model.headers)
    for (const [key, value] of Object.entries(options?.headers ?? {})) {
      if (value === null) headers.delete(key)
      else headers.set(key, value)
    }
    headers.set('authorization', `Bearer ${access}`)
    const account = accountIdFromToken(access)
    headers.set('chatgpt-account-id', account)
    headers.set('originator', 'dsh-codex')
    headers.set('accept', 'text/event-stream')
    headers.set('content-type', 'application/json')
    headers.set('openai-beta', 'responses=experimental')
    if (lite) headers.set(LITE_HEADER, 'true')
    if (options?.sessionId !== undefined) {
      headers.set('session-id', options.sessionId)
      headers.set('thread-id', options.sessionId)
      headers.set('x-client-request-id', options.sessionId)
    }
    headers.set(ROUTING_HINT_HEADER, routingHint(model.id, body))
    const maxRetries = MAX_NATIVE_COMPACTION_RETRIES
    const sessionId = options?.sessionId
    const turnId = sessionId === undefined ? undefined : this.runtimeOptions.getTurnId?.(sessionId)
    const retryScope = sessionId === undefined ? undefined : `compact:${this.runtimeOptions.getRetryScope?.(sessionId) ?? randomUUID()}`
    const state = this.getTurnState(sessionId, turnId, account)
    const observe = (received: Headers, websocket = false): void => {
      this.captureTurnState(state, received)
      this.observeHeaders(received, account, websocket)
    }
    const init = { method: 'POST', headers, redirect: 'error' as const, body: JSON.stringify(body) }
    if (codexModel(model)) {
      const startup = sessionId === undefined ? undefined : this.startups.get(sessionId)
      if (startup !== undefined) await waitForStartup(startup, options?.signal)
      const request: SocketRequest = {
        endpoint: OPENAI_CODEX_RESPONSES_URL,
        init,
        ...sessionId === undefined ? {} : { sessionId },
        ...retryScope === undefined ? {} : { retryScope },
        ...options?.signal === undefined ? {} : { signal: options.signal },
        ...options?.websocketConnectTimeoutMs === undefined ? {} : { connectionTimeout: options.websocketConnectTimeoutMs },
        ...options?.timeoutMs === undefined ? {} : { idleTimeout: options.timeoutMs },
        reuseContext: options?.cacheRetention !== 'none',
        maxRetries,
        onUpgrade: received => observe(received, true),
        onEvent: event => this.observeSocketEvent(event, state, account),
        turnState: () => state?.token,
      }
      for (;;) {
        this.ensureConnectionCurrent(generation)
        const response = await this.fetchWebSocket(request, headers, account, generation)
        if (response === undefined) break
        await options?.onResponse?.({ status: response.status, headers: responseHeaders(response.headers) }, model)
        if (!response.ok) throw new Error(`OpenAI Codex compact request failed with HTTP ${response.status}`)
        try {
          return await compactResponse(response, retained)
        } catch (error: unknown) {
          if (sessionId === undefined || retryScope === undefined || !this.takeStreamRetry(sessionId, retryScope)) throw error
        }
      }
    }
    if (state?.token !== undefined) headers.set(TURN_STATE_HEADER, state.token)
    let lastError: unknown
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      this.ensureConnectionCurrent(generation)
      let response: Response
      try {
        const signal = requestSignal(options?.signal, options?.timeoutMs)
        response = await (options?.fetch ?? this.requestFetch)(OPENAI_CODEX_RESPONSES_URL, {
          ...init,
          ...signal === undefined ? {} : { signal },
        })
      } catch (error: unknown) {
        if (options?.signal?.aborted === true || attempt === maxRetries) throw error
        lastError = error
        await waitForRetry(Math.min(4_000, 500 * 2 ** attempt), options?.signal)
        continue
      }
      observe(response.headers)
      await options?.onResponse?.({ status: response.status, headers: responseHeaders(response.headers) }, model)
      if (response.ok) return await compactResponse(response, retained)
      const detail = (await response.text()).slice(0, 1000)
      const error = new Error(`OpenAI Codex compact request failed with HTTP ${response.status}${detail.length === 0 ? '' : `: ${detail}`}`)
      if (!retryableStatus(response.status) || attempt === maxRetries) throw error
      lastError = error
      await waitForRetry(retryDelayMs(response, attempt), options?.signal)
    }
    throw lastError
  }
}
