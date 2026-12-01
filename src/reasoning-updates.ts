import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextSnapshotSection, GenerateOptions, RequestMessage, StreamChunk, UserMessage } from '@deepseek-ai/dsh-llm'
import type { Model, Api } from '@earendil-works/pi-ai'
import { OPENAI_CODEX_PROVIDER } from './store.ts'

const SECTION = 'dsh-codex/reasoning-effort'
const EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'openai-codex-reasoning': {
      readonly kind: 'openai-codex-reasoning'
      readonly form: 'snapshot'
      readonly sections: readonly ContextSnapshotSection[]
    }
  }
}

interface ReasoningUpdate {
  readonly model: string
  readonly previous: string
  readonly effort: string
  readonly marker: string
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}

function wireEffort(model: Model<Api>, effort: string | undefined): string | undefined {
  if (effort === undefined) return undefined
  const key = effort as keyof NonNullable<Model<Api>['thinkingLevelMap']>
  const mapped = model.thinkingLevelMap?.[key]
  const wire = mapped === undefined ? effort : mapped
  return wire !== null && EFFORTS.has(wire) ? wire : undefined
}

function readUpdate(message: RequestMessage): ReasoningUpdate | undefined {
  const source = message.source
  if (message.role !== 'user' || source?.kind !== 'openai-codex-reasoning'
    || source.form !== 'snapshot' || source.sections.length !== 1) return undefined
  const section = source.sections[0]
  if (section?.name !== SECTION || section.text.length > 512) return undefined
  let value: unknown
  try { value = JSON.parse(section.text) } catch { return undefined }
  const update = record(value)
  const model = update?.['model']
  const previous = update?.['previous']
  const effort = update?.['effort']
  const marker = update?.['marker']
  const block = message.content[0]
  if (typeof model !== 'string' || typeof previous !== 'string' || typeof effort !== 'string'
    || !EFFORTS.has(previous) || !EFFORTS.has(effort) || previous === effort
    || typeof marker !== 'string' || !/^\[Codex reasoning effort → [a-z]+ \([0-9a-f-]{36}\)\]$/u.test(marker)
    || message.content.length !== 1 || block?.type !== 'text' || block.text !== marker) return undefined
  return { model, previous, effort, marker }
}

function updateMessage(model: string, previous: string, effort: string): UserMessage {
  const marker = `[Codex reasoning effort → ${effort} (${randomUUID()})]`
  return createUserMessage({
    source: { kind: 'openai-codex-reasoning', form: 'snapshot', sections: [{
      name: SECTION, text: JSON.stringify({ model, previous, effort, marker }),
    }] },
    content: [{ type: 'text', text: marker }],
  })
}

/** Admit a durable marker at the first step that actually uses the new DSH selection. */
export function installReasoningUpdates(
  ctx: Context,
  resolve: (model: string) => Model<Api> | undefined,
): () => void {
  return ctx.on('agent/pre-step', async ({ agent, messages, modelSelection, step, signal }, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || signal.aborted || modelSelection.provider !== OPENAI_CODEX_PROVIDER
      || (decision.messages.length === 0 && (step === 1 || messages.length > 0))) return decision
    const previous = agent.session.requestHeader()?.config
    if (previous?.provider !== modelSelection.provider || previous.model !== modelSelection.model) return decision
    const model = resolve(modelSelection.model)
    if (model === undefined) return decision
    const oldEffort = wireEffort(model, previous.reasoningEffort)
    const chosen = modelSelection.reasoningEffort ?? (await ctx.llm.resolveCallConfig(modelSelection, signal)).reasoningEffort
    const effort = wireEffort(model, chosen)
    if (signal.aborted || oldEffort === undefined || effort === undefined || oldEffort === effort) return decision
    const latest = agent.session.deriveMessages().findLast(message => readUpdate(message)?.model === model.id)
    if (latest !== undefined && readUpdate(latest)?.effort === effort) return decision
    return { ...decision, messages: [...decision.messages, updateMessage(model.id, oldEffort, effort)] }
  }, { prepend: true })
}

function inputMarker(value: unknown): string | undefined {
  const item = record(value)
  const content = item?.['content']
  if (item?.['role'] !== 'user' || !Array.isArray(content) || content.length !== 1) return undefined
  const block = record(content[0])
  return block?.['type'] === 'input_text' && typeof block['text'] === 'string' ? block['text'] : undefined
}

/** Keep request transformations isolated even when sessions and auxiliary calls overlap. */
export class OpenAICodexReasoningUpdates {
  private readonly request = new AsyncLocalStorage<readonly ReasoningUpdate[]>()

  async *stream<Purpose extends string>(
    options: GenerateOptions<Purpose>,
    enabled: boolean,
    delegate: (options: GenerateOptions<Purpose>) => AsyncIterable<StreamChunk>,
  ): AsyncIterable<StreamChunk> {
    const updates: ReasoningUpdate[] = []
    const messages = options.messages.filter(message => {
      const update = readUpdate(message)
      if (update === undefined) return true
      if (!enabled || update.model !== options.model) return false
      updates.push(update)
      return true
    })
    const request = messages.length === options.messages.length ? options : { ...options, messages }
    const iterator = delegate(request)[Symbol.asyncIterator]()
    let finished = false
    try {
      while (true) {
        const result = await this.request.run(updates, () => iterator.next())
        if (result.done) {
          finished = true
          return
        }
        yield result.value
      }
    } finally {
      if (!finished) await this.request.run(updates, () => iterator.return?.())
    }
  }

  readonly transformPayload = (payload: Record<string, unknown>): Record<string, unknown> => {
    const updates = this.request.getStore()
    const input = payload['input']
    const reasoning = record(payload['reasoning'])
    if (updates === undefined || updates.length === 0 || !Array.isArray(input)) return payload
    const first = updates[0]!
    // Compaction, a route change, or an unsupported selection can start a new
    // reasoning series. Use the ordinary request effort if history is discontinuous.
    let effective = first.previous
    let continuous = true
    for (const update of updates) {
      continuous &&= update.previous === effective
      effective = update.effort
    }
    const replay = continuous && reasoning?.['effort'] === effective
    let position = 0
    const nextInput: unknown[] = []
    for (const item of input) {
      const marker = inputMarker(item)
      const update = updates[position]
      if (update !== undefined && marker === update.marker) {
        if (replay) nextInput.push({ type: 'configuration_update', reasoning: { effort: update.effort } })
        position++
      } else {
        if (marker !== undefined && updates.some(candidate => candidate.marker === marker)) {
          throw new Error('Codex reasoning update was duplicated or reordered')
        }
        nextInput.push(item)
      }
    }
    if (position !== updates.length) throw new Error('Codex reasoning update was missing from the Responses input')
    return {
      ...payload,
      input: nextInput,
      ...(replay ? { reasoning: { ...reasoning, effort: first.previous } } : {}),
    }
  }
}
