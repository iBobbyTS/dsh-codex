import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import LlmRuntime, { ToolCallId } from '@deepseek-ai/dsh-llm'
import { bindScopeParent, createScope } from '@deepseek-ai/dsh-scope'
import SessionStore from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import type { ResolvedToolSet } from '@deepseek-ai/dsh-tools'
import WebRuntime from '@deepseek-ai/dsh-web'
import { expect, it, vi } from 'vitest'
import * as Codex from '../src/index.ts'

it('composes the settings, account verification, Codex search, and turn-local fetch recovery', async () => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'dsh-codex-web-run-'))
  const ctx = new Context()
  try {
    vi.stubEnv('DSH_HOME', directory)
    const access = `e30.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': {
      chatgpt_account_id: 'test-account',
    } })).toString('base64url')}.signature`
    const fetch = vi.fn<typeof globalThis.fetch>(async input => {
      if (String(input) === Codex.OPENAI_CODEX_USAGE_URL) return Response.json({ rate_limit: {} })
      if (String(input) === Codex.OPENAI_CODEX_SEARCH_URL) return Response.json({ error: 'unavailable' }, { status: 503 })
      throw new Error('unexpected network destination')
    })
    vi.stubGlobal('fetch', fetch)

    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(WebRuntime)
    ctx.web.registerSearchProvider({
      id: 'deepseek-search-api', available: () => true,
      search: async () => ({ content: 'native search', sources: [], truncated: false }),
    })
    ctx.web.registerFetchProvider({
      id: 'http', available: () => true,
      fetch: async () => ({ statusCode: 200, url: 'https://example.com/', body: { kind: 'text', content: 'native page' }, truncated: false }),
    })

    let owner!: Context
    await ctx.plugin(Object.assign((inner: Context) => { owner = inner }, { inject: ['tools'] }))
    const preset = {}
    const presetCtx = createScope(owner, preset).ctx
    for (const name of ['web_search', 'web_fetch']) {
      presetCtx.tools.register(defineTool({
        name, description: name, parameters: {},
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        async execute() { return name },
      }))
    }
    const session = ctx.sessions.create()
    const subject = { id: session.id, session, status: 'idle' }
    const agent = Object.assign(subject, { ctx: createScope(owner, subject).ctx }) as unknown as Agent
    bindScopeParent(agent, preset)
    ctx.effect(() => ctx.agents.enter(agent))
    await ctx.agents.announce(agent, 'startup')
    await ctx.plugin(Codex)

    const signal = new AbortController().signal
    const step = async (provider: string) => ctx.tools.resolve({ agent, modelSelection: { provider, model: 'test' }, signal })
    const names = (tools: ResolvedToolSet) => [...tools.view(agent).keys()].sort()
    const original = await step('deepseek-official')
    expect(names(original)).toEqual(['web_fetch', 'web_search'])
    ctx.openAICodex.refreshSettings({ useCodexSearch: true })
    expect(names(await step('deepseek-official'))).toEqual(['web_fetch', 'web_search'])
    expect(fetch).not.toHaveBeenCalled()

    await ctx.openAICodex.credentials.modify(Codex.OPENAI_CODEX_PROVIDER, async () => ({
      type: 'oauth', access, refresh: 'unused', accountId: 'test-account', expires: Date.now() + 3_600_000,
    }))
    agent.session.append('turn/start', { turn: 1 })
    const active = await step('deepseek-official')
    expect(names(original)).toEqual(['web_fetch', 'web_search'])
    expect(names(active)).toEqual(['web_run'])
    const batch = await ctx.tools.execute({ agent, signal, toolSet: active, calls: [{
      type: 'tool-call', name: 'web_run', id: ToolCallId('search-1'),
      arguments: JSON.stringify({ weather: [{ location: 'Edmonton' }] }),
    }] })
    expect(batch.results[0]?.result.isError).toBe(true)
    expect(fetch.mock.calls.map(([input]) => String(input))).toEqual([Codex.OPENAI_CODEX_USAGE_URL, Codex.OPENAI_CODEX_SEARCH_URL])
    expect(names(await step('deepseek-official'))).toEqual(['web_fetch'])

    agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    agent.session.append('turn/start', { turn: 2 })
    expect(names(await step('openai-codex'))).toEqual(['web_run'])
    ctx.openAICodex.refreshSettings({ useCodexSearch: false })
    expect(names(await step('openai-codex'))).toEqual(['web_fetch', 'web_search'])
  } finally {
    await ctx.fiber.dispose()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    await rm(directory, { recursive: true, force: true })
  }
})
