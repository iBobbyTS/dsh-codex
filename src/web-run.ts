/** Codex web.run commands exposed as a flat DSH tool for every conversation provider. */
import type { ContentBlock, Message } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { InferValue, ToolDefinition, ToolExecution } from '@deepseek-ai/dsh-tools'
import { WebError } from '@deepseek-ai/dsh-web'
import { externalWebAccess, OpenAICodexSearchClient } from './search.ts'
import type { OpenAICodexSearchProviderOptions } from './search.ts'
import { validateWebRunCommands, WEB_RUN_PARAMETERS } from './web-run-commands.ts'
import type { WebRunCommands } from './web-run-commands.ts'

export const WEB_RUN_TOOL_NAME = 'web_run'

const SEARCH_REQUEST_TIMEOUT_MS = 55_000
// Codex budgets about four UTF-8 bytes per token for the 1k-token assistant tail.
const ASSISTANT_CONTEXT_BYTES = 4_000
const LITERATURE_MODELS = ['gpt-6.2-sol', 'gpt-6.2-astra']

const RESULT_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    output: { type: 'string', required: true },
    results: { type: 'array', required: true, items: { type: 'json' } },
  },
} as const

type WebRunResult = InferValue<typeof RESULT_SCHEMA>

export interface WebRunToolOptions extends Omit<OpenAICodexSearchProviderOptions, 'recordRequest'> {
  readonly resolveLiteratureModel?: () => string | undefined
  readonly onRequestError?: (exec: ToolExecution, error: unknown) => void
}

/** Accept only authored user text, plus the assistant text between the last two user messages. */
function recentInput(messages: readonly Message[]): object[] | undefined {
  const isUserText = (message: Message) => message.role === 'user' && message.source.kind === 'user'
    && message.content.some(block => block.type === 'text' && block.text.length > 0)
  const last = messages.findLastIndex(isUserText)
  if (last === -1) return undefined
  const previous = messages.slice(0, last).findLastIndex(isUserText)
  let assistantBytes = ASSISTANT_CONTEXT_BYTES
  return messages.slice(previous === -1 ? last : previous, last + 1).flatMap(message => {
    if (message.role !== 'assistant' && !isUserText(message)) return []
    const content = message.content.flatMap(block => {
      if (block.type !== 'text' || block.text.length === 0) return []
      if (message.role === 'user') return [{ type: 'input_text', text: block.text }]
      if (assistantBytes === 0) return []
      const bytes = Buffer.from(block.text)
      if (bytes.length <= assistantBytes) {
        assistantBytes -= bytes.length
        return [{ type: 'output_text', text: block.text }]
      }
      let end = assistantBytes
      while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--
      assistantBytes = 0
      return end === 0 ? [] : [{ type: 'output_text', text: bytes.toString('utf8', 0, end) }]
    })
    return content.length === 0 ? [] : [{ type: 'message', role: message.role, content }]
  })
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}

function resultFromResponse(response: unknown): WebRunResult {
  const payload = record(response)
  const output = payload?.output
  const results = payload?.results
  if (typeof output !== 'string' || (results != null && !Array.isArray(results))) {
    throw new WebError('OpenAI Codex returned an invalid web_run result', 'WEB_PROVIDER_ERROR')
  }
  return { output, results: (results ?? []) as WebRunResult['results'] }
}

function publicUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 8_192) return undefined
  try {
    const url = new URL(value)
    if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password) return url.href
  } catch { /* Unsupported result URL. */ }
}

function resultReferences(results: readonly unknown[]) {
  return results.flatMap(result => {
    const item = record(result)
    if (item === undefined) return []
    const refId = typeof item.ref_id === 'string' && item.ref_id.length > 0 ? item.ref_id.slice(0, 256) : undefined
    const imageUrl = publicUrl(item.image_url) ?? publicUrl(item.thumbnail_url)
    const url = publicUrl(item.url) ?? publicUrl(item.source_url) ?? imageUrl
    if (refId === undefined && url === undefined) return []
    return [{
      ...typeof item.type === 'string' ? { type: item.type.slice(0, 128) } : {},
      ...refId === undefined ? {} : { ref_id: refId },
      ...url === undefined ? {} : { url },
      ...imageUrl === undefined || imageUrl === url ? {} : { image_url: imageUrl },
      ...typeof item.title === 'string' ? { title: item.title.slice(0, 512) } : {},
      ...typeof item.snippet === 'string' ? { snippet: item.snippet.slice(0, 1_000) } : {},
    }]
  })
}

function renderResult(value: WebRunResult): ContentBlock[] {
  const refs = resultReferences(value.results)
  const references = refs.length > 0 ? `Search result references:\n${refs.map(ref => JSON.stringify(ref)).join('\n')}` : ''
  return [{ type: 'text', text: [value.output, references].filter(Boolean).join('\n\n') || 'No search results.' }]
}

function sourcesFromResults(results: readonly unknown[]) {
  const seen = new Set<string>()
  const sources: { url: string; title?: string; snippet?: string }[] = []
  for (const reference of resultReferences(results)) {
    const url = reference.url
    if (url === undefined || seen.has(url)) continue
    seen.add(url)
    sources.push({
      url,
      ...reference.title === undefined ? {} : { title: reference.title },
      ...reference.snippet === undefined ? {} : { snippet: reference.snippet },
    })
  }
  return sources
}

function modelForCommands(commands: WebRunCommands, options: WebRunToolOptions): string {
  if (!commands.literature_search_query?.length || LITERATURE_MODELS.includes(options.model)) return options.model
  return options.resolveLiteratureModel?.() ?? 'gpt-6.2-sol'
}

export function webRunTool(options: WebRunToolOptions): ToolDefinition {
  const client = new OpenAICodexSearchClient(options)
  return defineTool({
    name: WEB_RUN_TOOL_NAME,
    description: 'Access the internet via Codex. Search the web, scientific literature or images, open pages or numbered links, find text, capture PDF pages, and look up finance, weather, sports or time information. Batch independent operations in one call. Reuse returned reference IDs with open, click, find or screenshot. Set response_length to medium or long for four web queries.',
    parameters: WEB_RUN_PARAMETERS,
    timeoutMs: 60_000,
    isConcurrencySafe: () => true,
    output: {
      schema: RESULT_SCHEMA,
      render: (_args, value) => renderResult(value),
      presentationMeta: (_args, value) => ({ answer: value.output, results: value.results }),
    },
    async execute(commands, exec) {
      validateWebRunCommands(commands)
      exec.signal.throwIfAborted()
      const session = exec.agent?.session
      const input = recentInput(session?.deriveMessages() ?? [])
      const body = {
        id: session === undefined ? options.resolveRequestId() : String(session.id),
        model: modelForCommands(commands, options),
        ...input === undefined ? {} : { input },
        commands,
        settings: {
          search_context_size: options.contextSize,
          allowed_callers: ['direct'],
          external_web_access: externalWebAccess(options.mode),
        },
        max_output_tokens: options.maxOutputTokens,
      }
      const deadline = AbortSignal.timeout(SEARCH_REQUEST_TIMEOUT_MS)
      try {
        return resultFromResponse(await client.request(() => body, AbortSignal.any([exec.signal, deadline])))
      } catch (error: unknown) {
        if (exec.signal.aborted) throw error
        options.onRequestError?.(exec, error)
        if (deadline.aborted) throw new WebError('OpenAI Codex search request timed out', 'WEB_PROVIDER_ERROR', { cause: error })
        throw error
      }
    },
    presentCall: () => ({ card: 'generic', title: 'Search with Codex', kind: 'search' }),
    presentResult: (_args, result) => {
      if (result.isError) return undefined
      const meta = record(result.meta)
      if (meta === undefined || !Array.isArray(meta.results) || typeof meta.answer !== 'string') return undefined
      const sources = sourcesFromResults(meta.results)
      if (sources.length === 0) return undefined
      return { card: 'web', kind: 'search', sources, answer: meta.answer, truncated: false }
    },
  })
}
