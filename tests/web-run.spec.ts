import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAssistantMessage, createSystemMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { Message } from '@deepseek-ai/dsh-llm'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OPENAI_CODEX_SEARCH_URL } from '../src/search.ts'
import { OPENAI_CODEX_PROVIDER, OpenAICodexCredentialStore } from '../src/store.ts'
import { WEB_RUN_TOOL_NAME, webRunTool } from '../src/web-run.ts'
import type { WebRunToolOptions } from '../src/web-run.ts'

let root: string | undefined

afterEach(async () => {
  vi.restoreAllMocks()
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

async function credentialStore(signedIn = true): Promise<OpenAICodexCredentialStore> {
  root = await mkdtemp(join(await realpath(tmpdir()), 'dsh-openai-codex-web-run-'))
  const store = new OpenAICodexCredentialStore(join(root, 'auth.json'))
  if (signedIn) {
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
    await store.modify(OPENAI_CODEX_PROVIDER, () => Promise.resolve({
      type: 'oauth', expires: Date.now() + 3_600_000, refresh: 'refresh-secret', accountId: 'test-account',
      access: `${encode({ alg: 'none' })}.${encode({
        'https://api.openai.com/auth': { chatgpt_account_id: 'test-account' },
      })}.signature`,
    }))
  }
  return store
}

const fakeOutput = {
  output: 'Search answer',
  results: [
    { type: 'text_result', ref_id: 'turn0search0', url: 'https://example.com/paper', title: 'Paper' },
    { type: 'image_result', ref_id: 'turn0image0', image_url: 'https://example.com/photo.png' },
    { type: 'screenshot_result', ref_id: 'turn0pdf0', url: 'https://example.com/page.png', page: 0, extra: { future: true } },
  ],
}

async function setup(options: Partial<WebRunToolOptions> = {}, signedIn = true) {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(fakeOutput))
  const onRequestError = vi.fn()
  const tool = webRunTool({
    credentials: await credentialStore(signedIn),
    fetch,
    model: 'gpt-5.6-sol',
    mode: 'indexed',
    contextSize: 'high',
    maxOutputTokens: 3_500,
    resolveRequestId: () => 'fallback-search-id',
    onRequestError,
    ...options,
  })
  return { tool, fetch, onRequestError }
}

function call(messages: readonly Message[] = [], signal = new AbortController().signal): ToolRunContext {
  const id = ToolCallId('test-web-run')
  return {
    callId: id,
    rootCallId: id,
    name: WEB_RUN_TOOL_NAME,
    arguments: {},
    signal,
    token: Symbol() as ToolRunContext['token'],
    deferContext() {},
    concludeTurn() {},
    agent: { session: { id: 'actual-search-id', deriveMessages: () => messages } } as NonNullable<ToolRunContext['agent']>,
  }
}

describe('web_run Codex search protocol', () => {
  it('sends every command in one batch and retains text, media references, and structured results', async () => {
    const { tool, fetch } = await setup({ resolveLiteratureModel: () => 'gpt-6.2-astra' })
    const args = {
      search_query: [{ q: 'updated references', domains: ['example.com'], recency: 12 }],
      literature_search_query: [{ q: 'scientific references' }],
      image_query: [{ q: 'pictures' }],
      open: [{ ref_id: 'turn0search0', lineno: 12 }],
      click: [{ ref_id: 'turn0search0', id: 4 }],
      find: [{ ref_id: 'https://example.com/paper', pattern: 'abstract' }],
      screenshot: [{ ref_id: 'turn0pdf0', pageno: 0 }],
      finance: [{ ticker: 'AMD', type: 'equity', market: 'USA' }],
      weather: [{ location: 'CA, Alberta, Calgary', start: '2026-12-02', duration: 4 }],
      sports: [{ tool: 'sports', fn: 'schedule', league: 'nba', team: 'GSW', opponent: 'LAL', date_from: '2026-12-03', date_to: '2026-12-09', num_games: 2, locale: 'en-US' }],
      time: [{ utc_offset: '-07:00' }],
      response_length: 'long',
    }
    const result = await tool.execute(args, call())
    expect(result).toEqual(fakeOutput)
    const [url, init] = fetch.mock.calls[0]!
    const headers = new Headers(init?.headers)
    expect(url).toBe(OPENAI_CODEX_SEARCH_URL)
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' })
    expect(headers.get('authorization')).toMatch(/^Bearer /)
    expect(headers.get('chatgpt-account-id')).toBe('test-account')
    expect(JSON.parse(init?.body as string)).toEqual({
      id: 'actual-search-id', model: 'gpt-6.2-astra', commands: args,
      settings: { allowed_callers: ['direct'], external_web_access: 'indexed', search_context_size: 'high' },
      max_output_tokens: 3_500,
    })
    const rendered = tool.output.render(args, fakeOutput)
    const meta = tool.output.presentationMeta?.(args, fakeOutput)
    expect(rendered).toEqual([{ type: 'text', text: expect.stringContaining('"ref_id":"turn0pdf0"') }])
    expect(meta).toEqual({ answer: 'Search answer', results: fakeOutput.results })
    expect(tool.presentResult?.(args, { content: rendered, isError: false, ...(meta === undefined ? {} : { meta }) })).toMatchObject({
      card: 'web', kind: 'search', sources: expect.arrayContaining([{ url: 'https://example.com/photo.png' }]),
    })
  })

  it('uses the same session ID for later commands and copies only bounded conversation text', async () => {
    const { tool, fetch } = await setup()
    fetch.mockImplementation(async () => Response.json(fakeOutput))
    const user = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
    const assistant = (text: string) => createAssistantMessage({
      content: [{ type: 'text', text }], source: { provider: 'other', model: 'other-model' },
    })
    const messages = [
      createSystemMessage('private system'), user('older user'), assistant('older assistant'),
      user('previous'), assistant('𠮷'.repeat(1_100)), user('latest'), assistant('after latest'),
    ]
    const execution = call(messages)
    await tool.execute({ image_query: [{ q: 'initial' }] }, execution)
    await tool.execute({ open: [{ ref_id: 'turn0image0' }] }, execution)
    const bodies = fetch.mock.calls.map(([, init]) => JSON.parse(init?.body as string))
    expect(bodies.map(body => body.id)).toEqual(['actual-search-id', 'actual-search-id'])
    expect(bodies[0]).toMatchObject({ model: 'gpt-5.6-sol', input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'previous' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '𠮷'.repeat(1_000) }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'latest' }] },
    ] })
    expect(bodies[1]?.commands).toEqual({ open: [{ ref_id: 'turn0image0' }] })
  })

  it('reports HTTP failures including authorization even when the body is not JSON', async () => {
    const { tool, fetch, onRequestError } = await setup()
    fetch.mockResolvedValue(new Response('unavailable', { status: 403 }))
    const execution = call()
    await expect(tool.execute({ search_query: [{ q: 'q' }] }, execution))
      .rejects.toMatchObject({ code: 'WEB_PROVIDER_CREDENTIAL_MISSING' })
    expect(onRequestError).toHaveBeenCalledExactlyOnceWith(execution, expect.objectContaining({ code: 'WEB_PROVIDER_CREDENTIAL_MISSING' }))
  })

  it('reports credential and malformed response failures', async () => {
    const missing = await setup({}, false)
    await expect(missing.tool.execute({ search_query: [{ q: 'q' }] }, call()))
      .rejects.toMatchObject({ code: 'WEB_PROVIDER_CREDENTIAL_MISSING' })
    expect(missing.onRequestError).toHaveBeenCalledOnce()
    expect(missing.fetch).not.toHaveBeenCalled()
    await rm(root!, { recursive: true, force: true })

    const invalid = await setup()
    invalid.fetch.mockResolvedValue(Response.json({ output: '', results: {} }))
    await expect(invalid.tool.execute({ search_query: [{ q: 'q' }] }, call()))
      .rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
    expect(invalid.onRequestError).toHaveBeenCalledOnce()
  })

  it('reports an upstream request deadline while treating caller aborts as cancellation', async () => {
    const { tool, fetch, onRequestError } = await setup()
    const deadline = new AbortController()
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal)
    fetch.mockImplementationOnce(async () => {
      deadline.abort(new DOMException('deadline', 'TimeoutError'))
      throw deadline.signal.reason
    })
    await expect(tool.execute({ open: [{ ref_id: 'https://example.com' }] }, call()))
      .rejects.toThrow('search request timed out')
    expect(onRequestError).toHaveBeenCalledOnce()

    vi.restoreAllMocks()
    onRequestError.mockClear()
    const caller = new AbortController()
    fetch.mockImplementationOnce(async () => {
      caller.abort(new DOMException('stopped', 'AbortError'))
      throw caller.signal.reason
    })
    await expect(tool.execute({ open: [{ ref_id: 'https://example.com' }] }, call([], caller.signal)))
      .rejects.toMatchObject({ code: 'WEB_ABORTED' })
    expect(onRequestError).not.toHaveBeenCalled()
  })

  it('rejects invalid input without emitting a request failure', async () => {
    const { tool, fetch, onRequestError } = await setup()
    await expect(tool.execute({ screenshot: [{ ref_id: 'turn0pdf0', pageno: -1 }] }, call()))
      .rejects.toThrow('must be a non-negative safe integer')
    await expect(tool.execute({ search_query: Array.from({ length: 4 }, () => ({ q: 'x' })) }, call()))
      .rejects.toThrow('set response_length to medium or long')
    expect(fetch).not.toHaveBeenCalled()
    expect(onRequestError).not.toHaveBeenCalled()
  })
})
