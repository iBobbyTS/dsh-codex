import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { ScopeKey } from '@deepseek-ai/dsh-scope'
import type { Session, SessionSeq } from '@deepseek-ai/dsh-session'
import type { ToolActivationContext, ToolDefinition, ToolExecution } from '@deepseek-ai/dsh-tools'

export interface WebRunPolicyOptions {
  readonly enabled: () => boolean
  readonly ready: (signal: AbortSignal) => Promise<boolean>
  readonly createTool: (onRequestError: (execution: ToolExecution) => void) => ToolDefinition
}

type ToolMode = 'native' | 'codex' | 'fetch-only'

interface InheritedTools {
  readonly parent: ScopeKey | undefined
  readonly search: ToolDefinition | undefined
  readonly fetch: ToolDefinition | undefined
}

interface InstalledTools {
  readonly inherited: InheritedTools
  readonly release: () => void
}

function inactiveOrDuplicate(error: unknown, tool: string): boolean {
  return error instanceof Error && (
    ('code' in error && error.code === 'INACTIVE_EFFECT')
    || error.message === `tool "${tool}" is already registered in this scope`
  )
}

/** Admit a stable set of search definitions for each DSH model step. */
export function installWebRunPolicy(ctx: Context, options: WebRunPolicyOptions): void {
  const failedTurns = new WeakMap<Session, SessionSeq>()
  const requests = new WeakMap<ToolExecution, SessionSeq>()
  const steps = new WeakMap<ToolActivationContext, Promise<ToolMode>>()
  const installed = new Map<Agent, InstalledTools>()
  const pending = new WeakSet<Agent>()
  let reconciling = false
  let active = true

  const currentTurn = (agent: Agent): SessionSeq | null => ctx.agents.turnBoundaryOf(agent.session).openTurnStartSeq
  const failed = (agent: Agent): boolean => failedTurns.get(agent.session) === currentTurn(agent)

  const stepMode = (activation: ToolActivationContext): Promise<ToolMode> => {
    const cached = steps.get(activation)
    if (cached !== undefined) return cached
    const decide = async (): Promise<ToolMode> => {
      if (!options.enabled()) return 'native'
      if (failed(activation.agent)) return 'fetch-only'
      try {
        return await options.ready(activation.signal) ? 'codex' : 'native'
      } catch {
        activation.signal.throwIfAborted()
        return 'native'
      }
    }
    const mode = decide()
    steps.set(activation, mode)
    return mode
  }

  const webRun = options.createTool(execution => {
    const request = requests.get(execution)
    const agent = execution.agent
    if (request !== undefined && agent !== undefined && ctx.agents.get(agent.id) === agent && currentTurn(agent) === request) {
      failedTurns.set(agent.session, request)
    }
  })
  const definition: ToolDefinition = {
    ...webRun,
    async execute(args, execution) {
      const agent = execution.agent
      const turn = agent === undefined ? null : currentTurn(agent)
      if (agent !== undefined && failedTurns.get(agent.session) === turn) {
        throw new Error('Codex search is unavailable for this turn. Use web_fetch for known URLs.')
      }
      if (turn !== null) requests.set(execution, turn)
      try {
        return await webRun.execute(args, execution)
      } finally {
        requests.delete(execution)
      }
    },
  }

  const installAgent = (agent: Agent, inherited: InheritedTools): void => {
    if (ctx.tools.get(webRun.name, agent) !== undefined) return
    const search = ctx.tools.get('web_search', agent)
    const fetch = ctx.tools.get('web_fetch', agent)
    if ((search !== undefined && search !== inherited.search) || (fetch !== undefined && fetch !== inherited.fetch)) return
    const dispose: Array<() => void> = []
    const register = (tool: ToolDefinition, when: (activation: ToolActivationContext) => Promise<boolean>): boolean => {
      try {
        dispose.push(agent.ctx.tools.register(tool, { when }))
        return true
      } catch (error: unknown) {
        if (!inactiveOrDuplicate(error, tool.name)) throw error
        return false
      }
    }
    const release = (): void => { for (const unregister of dispose.reverse()) unregister() }
    try {
      // Stock preset tools live in a parent scope. Keep their native readiness
      // checks and keep the registrations stable while the setting changes.
      const nativeSearch = search === undefined || register(search, async activation =>
        await stepMode(activation) === 'native' && await ctx.web.searchReady(activation.modelSelection.provider))
      const nativeFetch = nativeSearch && (fetch === undefined || register(fetch, async activation =>
        await stepMode(activation) !== 'codex' && await ctx.web.fetchReady(activation.modelSelection.provider)))
      if (nativeFetch && register(definition, async activation => await stepMode(activation) === 'codex')) {
        installed.set(agent, { inherited, release })
      } else release()
    } catch (error: unknown) {
      release()
      throw error
    }
  }

  const reconcile = (agent: Agent, stepSettled = false): void => {
    if (!active || reconciling) return
    const parent = scopeParentOf(agent)
    const inherited = {
      parent,
      search: ctx.tools.get('web_search', parent),
      fetch: ctx.tools.get('web_fetch', parent),
    }
    const current = installed.get(agent)
    if (current !== undefined && current.inherited.parent === parent && current.inherited.search === inherited.search
      && current.inherited.fetch === inherited.fetch) {
      pending.delete(agent)
      return
    }
    if (!stepSettled && agent.status === 'running') {
      pending.add(agent)
      return
    }
    pending.delete(agent)
    reconciling = true
    try {
      installed.delete(agent)
      current?.release()
      installAgent(agent, inherited)
    } finally {
      reconciling = false
    }
  }

  ctx.on('session/event', (session, event) => {
    if (event.type !== 'step/end') return
    const agent = ctx.agents.get(session.id)
    if (agent?.session === session && pending.has(agent)) reconcile(agent, true)
  })
  // Publication follows preset setup and precedes the first model step.
  ctx.on('agent/created', ({ agent }) => { reconcile(agent, true); return undefined })
  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle' && pending.has(agent)) reconcile(agent)
  })
  ctx.on('agent/disposed', ({ agent }) => { installed.delete(agent); pending.delete(agent) })
  ctx.on('tools/change', () => {
    if (active && !reconciling) for (const agent of ctx.agents.list()) reconcile(agent)
  })
  for (const agent of ctx.agents.list()) reconcile(agent)
  ctx.effect(() => () => {
    active = false
    for (const entry of installed.values()) entry.release()
    installed.clear()
  }, 'dsh-openai-codex: web_run')
}
