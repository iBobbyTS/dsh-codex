import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { agentEvents } from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { bindScopeParent, createScope } from '@deepseek-ai/dsh-scope'
import SessionStore from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import type { ResolvedToolSet, ToolExecution } from '@deepseek-ai/dsh-tools'
import WebRuntime from '@deepseek-ai/dsh-web'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installWebRunPolicy } from '../src/web-run-policy.ts'

const signal = new AbortController().signal
const context = (agent: Agent, provider = 'openai-codex') => ({
  agent, signal, modelSelection: { provider, model: 'test' },
})

let root: Context | undefined
afterEach(async () => { await root?.fiber.dispose(); root = undefined })

async function fixture(mountImmediately = true) {
  const ctx = new Context()
  root = ctx
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(WebRuntime)
  let searchReady = true
  let accountReady = true
  let enabled = false
  let onTool = async (_execution: ToolExecution, _fail: (execution: ToolExecution) => void): Promise<string> => 'codex'
  const ready = vi.fn(async () => accountReady)
  vi.spyOn(ctx.web, 'searchReady').mockImplementation(async () => searchReady)
  vi.spyOn(ctx.web, 'fetchReady').mockResolvedValue(true)

  let scopeOwner!: Context
  await ctx.plugin(Object.assign((inner: Context) => { scopeOwner = inner }, { inject: ['tools'] }))
  const presetKey = {}
  const fillPreset = (key: object, searchValue = 'web_search') => {
    const preset = createScope(scopeOwner, key)
    for (const name of ['web_search', 'web_fetch']) preset.ctx.tools.register(defineTool({
      name,
      description: name,
      parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute() { return name === 'web_search' ? searchValue : name },
    }))
  }
  fillPreset(presetKey)
  const bindings = new WeakMap<Agent, ReturnType<typeof bindScopeParent>>()
  const createAgent = (): Agent => {
    const session = ctx.sessions.create()
    const seed = { id: session.id, session, status: 'idle' }
    const scope = createScope(scopeOwner, seed)
    const agent = Object.assign(seed, { ctx: scope.ctx }) as unknown as Agent
    bindings.set(agent, bindScopeParent(agent, presetKey))
    ctx.effect(() => ctx.agents.enter(agent))
    return agent
  }
  const first = createAgent()
  await ctx.agents.announce(first, 'startup')
  const mount = () => ctx.plugin(Object.assign((policyCtx: Context) => installWebRunPolicy(policyCtx, {
    enabled: () => enabled,
    ready,
    createTool: fail => defineTool({
      name: 'web_run',
      description: 'Codex search',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(_args, execution) { return await onTool(execution, fail) },
    }),
  }), { inject: ['agents', 'tools', 'web'] }))
  const plugin = mountImmediately ? mount() : undefined
  if (plugin !== undefined) await plugin
  let ordinal = 0
  return {
    ctx, first, ready, plugin, mount,
    async addAgent() {
      const agent = createAgent()
      await ctx.agents.announce(agent, 'startup')
      return agent
    },
    status(agent: Agent, status: Agent['status']) {
      Object.assign(agent, { status })
      agentEvents(ctx, agent).emit('agent/status', { status })
    },
    replacePreset(agent: Agent, searchValue: string) {
      const key = {}
      fillPreset(key, searchValue)
      bindings.get(agent)?.rebind(key)
      ctx.emit('tools/change')
    },
    enable(value: boolean) { enabled = value },
    authenticate(value: boolean) { accountReady = value },
    setNativeReadiness(value: boolean) { searchReady = value },
    onSearch(value: typeof onTool) { onTool = value },
    async step(agent = first, provider?: string) { return await ctx.tools.resolve(context(agent, provider)) },
    async call(agent: Agent, toolSet: ResolvedToolSet, name = 'web_run') {
      const batch = await ctx.tools.execute({
        agent, toolSet, signal,
        calls: [{ type: 'tool-call', name, id: ToolCallId(`search-${++ordinal}`), arguments: '{}' }],
      })
      return batch.results[0]?.result
    },
  }
}

function names(step: ResolvedToolSet, agent: Agent): string[] {
  return [...step.view(agent).keys()].sort()
}

describe('Codex web_run tool admission', () => {
  it('changes existing and new agents on the next step while keeping the active step intact', async () => {
    const app = await fixture()
    const native = await app.step()
    expect(names(native, app.first)).toEqual(['web_fetch', 'web_search'])
    app.enable(true)
    expect(names(native, app.first)).toEqual(['web_fetch', 'web_search'])
    expect(await app.call(app.first, native, 'web_search')).toMatchObject({ isError: false, value: 'web_search' })

    const codex = await app.step()
    expect(names(codex, app.first)).toEqual(['web_run'])
    expect(app.ready).toHaveBeenCalledTimes(1)
    const other = await app.addAgent()
    expect(names(await app.step(other, 'deepseek-official'), other)).toEqual(['web_run'])

    app.enable(false)
    expect(names(codex, app.first)).toEqual(['web_run'])
    expect(names(await app.step(), app.first)).toEqual(['web_fetch', 'web_search'])
  })

  it('uses native availability for unauthenticated accounts and keeps a single mode across asynchronous readiness', async () => {
    const app = await fixture()
    app.enable(true)
    app.authenticate(false)
    app.setNativeReadiness(false)
    expect(names(await app.step(), app.first)).toEqual(['web_fetch'])

    let finish!: (value: boolean) => void
    app.ready.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const pending = app.step()
    app.enable(false)
    finish(true)
    expect(names(await pending, app.first)).toEqual(['web_run'])
    expect(names(await app.step(), app.first)).toEqual(['web_fetch'])
  })

  it('restores only native fetch after a request error, isolates sessions, and retries in a new turn', async () => {
    const app = await fixture()
    const agent = app.first
    const other = await app.addAgent()
    app.enable(true)
    agent.session.append('turn/start', { turn: 1 })
    other.session.append('turn/start', { turn: 1 })
    const fails = vi.fn(async (execution: ToolExecution, fail: (execution: ToolExecution) => void) => {
      fail(execution)
      throw new Error('Codex request failed')
    })
    app.onSearch(fails)
    const codex = await app.step()
    expect(await app.call(agent, codex)).toMatchObject({ isError: true })
    expect(names(codex, agent)).toEqual(['web_run'])
    expect(await app.call(agent, codex)).toMatchObject({ isError: true })
    expect(fails).toHaveBeenCalledTimes(1)

    app.ready.mockClear()
    const fallback = await app.step()
    expect(names(fallback, agent)).toEqual(['web_fetch'])
    expect(app.ready).not.toHaveBeenCalled()
    expect(await app.call(agent, fallback, 'web_fetch')).toMatchObject({ isError: false, value: 'web_fetch' })
    expect(names(await app.step(other), other)).toEqual(['web_run'])
    agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    agent.session.append('turn/start', { turn: 2 })
    expect(names(await app.step(), agent)).toEqual(['web_run'])
  })

  it('leaves the tool available after an ordinary argument error and restores native definitions on unload', async () => {
    const app = await fixture()
    app.enable(true)
    app.first.session.append('turn/start', { turn: 1 })
    app.onSearch(async () => { throw new Error('invalid arguments') })
    expect(await app.call(app.first, await app.step())).toMatchObject({ isError: true })
    expect(names(await app.step(), app.first)).toEqual(['web_run'])
    await app.plugin?.dispose()
    expect(names(await app.step(), app.first)).toEqual(['web_fetch', 'web_search'])
  })

  it('ignores a late request error after the owning turn ends', async () => {
    const app = await fixture()
    const agent = app.first
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    app.enable(true)
    agent.session.append('turn/start', { turn: 1 })
    app.onSearch(async (execution, fail) => {
      entered.resolve()
      await release.promise
      fail(execution)
      throw new Error('Codex request failed after the turn ended')
    })
    const request = app.call(agent, await app.step())
    await entered.promise
    agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    agent.session.append('turn/start', { turn: 2 })
    release.resolve()
    expect(await request).toMatchObject({ isError: true })
    expect(names(await app.step(), agent)).toEqual(['web_run'])
  })

  it('preserves an active step across unrelated tools/change and refreshes after a native replacement', async () => {
    const app = await fixture()
    const agent = app.first
    const initial = await app.step()
    agent.session.append('turn/start', { turn: 1 })
    agent.session.append('step/start', { turn: 1, step: 1 })
    app.status(agent, 'running')
    app.ctx.emit('tools/change')
    expect(names(initial, agent)).toEqual(['web_fetch', 'web_search'])
    app.replacePreset(agent, 'new-search')
    expect(await app.call(agent, initial, 'web_search')).toMatchObject({ isError: false, value: 'web_search' })
    agent.session.append('step/end', { turn: 1, step: 1 })
    expect(await app.call(agent, await app.step(), 'web_search')).toMatchObject({ isError: false, value: 'new-search' })
  })

  it('defers a new policy mounted during an existing step until that step settles', async () => {
    const app = await fixture(false)
    const agent = app.first
    const initial = await app.step()
    agent.session.append('turn/start', { turn: 1 })
    agent.session.append('step/start', { turn: 1, step: 1 })
    app.status(agent, 'running')
    app.enable(true)
    await app.mount()
    expect(names(initial, agent)).toEqual(['web_fetch', 'web_search'])
    expect(await app.call(agent, initial, 'web_search')).toMatchObject({ isError: false, value: 'web_search' })
    agent.session.append('step/end', { turn: 1, step: 1 })
    expect(names(await app.step(), agent)).toEqual(['web_run'])
  })
})
