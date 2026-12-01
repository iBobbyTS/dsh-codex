/** Codex WebSocket frames are exposed as SSE so pi-ai keeps parsing assistant output. */

import { createHash } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { zstdDecompressSync } from 'node:zlib'
import { getGlobalDispatcher, WebSocket } from 'undici'
import type { Dispatcher } from 'undici'

type JsonRecord = Record<string, unknown>
export type ConnectCodexWebSocket = (
  url: string,
  headers: Headers,
  onUpgrade: (headers: Headers) => void,
  onHandshakeFailure: (status: number, headers: Headers) => void,
) => WebSocket

const STREAM_IDLE_MS = 300_000
const CONNECT_TIMEOUT_MS = 15_000
const STREAM_RETRIES = 5
const MAX_TIMER_MS = 2 ** 31 - 1
const TURN_STATE = 'x-codex-turn-state'
const LITE_HEADER = 'x-openai-internal-codex-responses-lite'
const LITE_METADATA = 'ws_request_header_x_openai_internal_codex_responses_lite'
const encoder = new TextEncoder()

interface Continuation {
  readonly body: JsonRecord
  readonly responseId: string
  readonly output: readonly unknown[]
}

interface SocketEntry {
  readonly socket: WebSocket
  readonly sessionId?: string
  readonly key: string
  busy: boolean
  maxMessageBytes?: number
  previous: Continuation | undefined
}

export interface CodexSocketRequest {
  readonly endpoint: string
  readonly init: RequestInit
  readonly sessionId?: string
  readonly signal?: AbortSignal
  readonly connectionTimeout?: number
  readonly idleTimeout?: number
  readonly reuseContext?: boolean
  readonly maxRetries?: number
  readonly retryScope?: string
  readonly onUpgrade: (headers: Headers) => void
  readonly onEvent: (event: JsonRecord) => void
  readonly turnState: () => string | undefined
}

interface PreparedSocket {
  readonly body: JsonRecord
  readonly source: Headers
  readonly dispatcher: Dispatcher
  readonly connectionKey: string
  readonly owner: string
  readonly signal: AbortSignal
  readonly idleMs: number
  readonly lite: boolean
}

interface SocketRetryState {
  readonly scope?: string
  readonly owner: string
  failures: number
  deadline?: number
  streamRetry?: boolean
}

class SocketFailure extends Error {
  constructor(
    message: string,
    readonly action: 'retry' | 'fallback' | 'terminal',
    readonly deadline?: number,
    readonly status?: number,
    readonly headers?: Headers,
  ) {
    super(message)
  }
}

function record(value: unknown): JsonRecord | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as JsonRecord : undefined
}

function decodeRequest(init: RequestInit, headers: Headers): JsonRecord | undefined {
  const body = init.body
  try {
    if (typeof body === 'string') return record(JSON.parse(body))
    if (!(body instanceof Uint8Array)) return undefined
    const bytes = headers.get('content-encoding') === 'zstd' ? zstdDecompressSync(body) : body
    return record(JSON.parse(Buffer.from(bytes).toString('utf8')))
  } catch {
    return undefined
  }
}

export function decodeCodexHeaders(value: unknown): Headers {
  const headers = new Headers()
  for (const [name, raw] of Object.entries(record(value) ?? {})) {
    const values = Array.isArray(raw) ? raw : [raw]
    for (const value of values) {
      if (typeof value === 'string') {
        try { headers.append(name, value) } catch { /* Ignore invalid peer header values. */ }
      }
    }
  }
  return headers
}

function makeConnector(dispatcher: Dispatcher): ConnectCodexWebSocket {
  return (url, headers, onUpgrade, onHandshakeFailure) => {
    const headersRecord: Record<string, string> = {}
    headers.forEach((value, key) => { headersRecord[key] = value })
    return new WebSocket(url, {
      headers: headersRecord,
      dispatcher: dispatcher.compose(dispatch => (options, handler) => dispatch(options, new Proxy(handler, {
        get(target, property) {
          if (property === 'onRequestUpgrade') {
            const onRequestUpgrade: NonNullable<Dispatcher.DispatchHandler['onRequestUpgrade']> = (...args) => {
              if (args[1] === 101) onUpgrade(decodeCodexHeaders(args[2]))
              return target.onRequestUpgrade?.(...args)
            }
            return onRequestUpgrade
          }
          if (property === 'onResponseStart') {
            const onResponseStart: NonNullable<Dispatcher.DispatchHandler['onResponseStart']> = (...args) => {
              if (args[1] >= 300) onHandshakeFailure(args[1], decodeCodexHeaders(args[2]))
              // Skip Undici's automatic URL-credentials replay. Codex owns the OAuth refresh.
              if (args[1] === 401) {
                args[0].abort(new Error('Codex WebSocket upgrade returned HTTP 401'))
                return
              }
              return target.onResponseStart?.(...args)
            }
            return onResponseStart
          }
          const member: unknown = Reflect.get(target, property)
          return typeof member === 'function' ? member.bind(target) : member
        },
      }))),
    })
  }
}

function continuationProperties(body: JsonRecord): JsonRecord {
  const {
    input: _input, client_metadata: _metadata, stream_options: _streamOptions,
    access_programs: _programs, request_country: _country, ...rest
  } = body
  return rest
}

function toolResultObservations(metadata: unknown): unknown[] {
  const calls = record(metadata)?.['executed_tool_calls']
  if (!Array.isArray(calls)) return []
  return calls.flatMap((value, index) => {
    const call = record(value)
    if (call === undefined || call['tool_result_metadata'] == null) return []
    return [[index, call['name'], call['arguments'], call['tool_result_metadata']]]
  })
}

function sameItem(previous: unknown, current: unknown): boolean {
  if (isDeepStrictEqual(previous, current)) return true
  const left = record(previous)
  const right = record(current)
  if (left === undefined || right === undefined) return false
  const { internal_chat_message_metadata_passthrough: previousMetadata, ...previousItem } = left
  const { internal_chat_message_metadata_passthrough: currentMetadata, ...currentItem } = right
  return isDeepStrictEqual(previousItem, currentItem)
    && isDeepStrictEqual(toolResultObservations(previousMetadata), toolResultObservations(currentMetadata))
}

function continuationPayload(body: JsonRecord, previous: Continuation | undefined): JsonRecord {
  if (previous === undefined || !isDeepStrictEqual(continuationProperties(body), continuationProperties(previous.body))) return body
  const input = body['input']
  if (!Array.isArray(input) || !Array.isArray(previous.body['input'])) return body
  const prefix = [...previous.body['input'], ...previous.output]
  if (input.length < prefix.length || !prefix.every((item, index) => sameItem(item, input[index]))) return body
  return { ...body, previous_response_id: previous.responseId, input: input.slice(prefix.length) }
}

function retryDeadline(headers: Headers): number | undefined {
  const value = headers.get('retry-after')?.trim()
  if (!value) return undefined
  const delay = /^\d+$/u.test(value) ? Number(value) * 1_000 : Date.parse(value) - Date.now()
  return Number.isSafeInteger(delay) ? performance.now() + Math.max(0, delay) : undefined
}

const TERMINAL_PROVIDER_CODES = new Set([
  'insufficient_quota', 'credit_balance_exhausted', 'usage_limit_reached', 'usage_not_included',
  'api_key_spend_limit_exceeded', 'project_spend_limit_exceeded', 'organization_spend_limit_exceeded',
  'invalid_prompt', 'invalid_request_error', 'invalid_access_program', 'unsupported_access_program',
  'inference_hook_denied', 'context_length_exceeded', 'content_policy_violation', 'cyber_policy',
  'bio_policy', 'misalignment_policy_violation', 'access_program_not_enabled', 'budget_reached',
  'audio_too_large', 'audio_too_short', 'invalid_audio', 'invalid_audio_data', 'invalid_audio_format',
  'missing_audio_sample_rate', 'flex_unavailable', 'model_not_found',
])

function retryableStatus(status: unknown): boolean {
  return typeof status === 'number' && (status === 408 || status === 429 || (status >= 500 && status < 600))
}

function eventFailure(event: JsonRecord): SocketFailure | undefined {
  const response = record(event['response'])
  const rawType = event['type']
  const type = (rawType === 'response.done' || rawType === 'response.completed') && response?.['status'] === 'failed'
    ? 'response.failed' : rawType
  if (type !== 'error' && type !== 'response.failed') return undefined
  const error = record(event['error']) ?? record(response?.['error']) ?? event
  const code = event['code'] ?? error['code']
  const status = event['status'] ?? event['status_code'] ?? error['status']
  const deadline = retryDeadline(decodeCodexHeaders(error['headers'])) ?? retryDeadline(decodeCodexHeaders(event['headers']))
  const message = typeof error['message'] === 'string' ? error['message'] : 'Codex WebSocket request failed'
  if (code === 'previous_response_not_found' || code === 'websocket_connection_limit_reached') {
    return new SocketFailure(message, 'retry', deadline)
  }
  if (code === 'websocket_message_too_large' || status === 426) return new SocketFailure(message, 'fallback', deadline)
  if (typeof code === 'string' && TERMINAL_PROVIDER_CODES.has(code)) return undefined
  if (code === 'server_is_overloaded' || code === 'policy_capacity_unavailable') {
    return deadline === undefined ? undefined : new SocketFailure(message, 'retry', deadline)
  }
  if (code === 'rate_limit_exceeded' || code === 'slow_down') {
    const advice = /try again in\s*(\d+(?:\.\d+)?)\s*(ms|s|seconds?)/iu.exec(message)
    const ms = advice === null ? undefined : Number(advice[1]) * (advice[2]?.toLowerCase() === 'ms' ? 1 : 1_000)
    return new SocketFailure(message, 'retry', deadline ?? (ms === undefined ? undefined : performance.now() + ms))
  }
  if (retryableStatus(status) || (type === 'response.failed' && status === undefined)) {
    return new SocketFailure(message, 'retry', deadline)
  }
  return undefined
}

function hasReportedError(event: JsonRecord): boolean {
  const error = record(event['error']) ?? event
  const status = event['status'] ?? event['status_code'] ?? error['status']
  const code = event['code'] ?? error['code']
  return (typeof status === 'number' && (status < 200 || status >= 300))
    || (typeof code === 'string' && TERMINAL_PROVIDER_CODES.has(code))
    || code === 'server_is_overloaded' || code === 'policy_capacity_unavailable'
    || eventFailure(event) !== undefined
}

function retryError(error: SocketFailure): Error {
  // Harness consumes pi-ai's string projection of a thrown stream error.
  return new Error('Codex WebSocket connection failed: ' + error.message)
}

function piEvent(event: JsonRecord): JsonRecord {
  if (event['type'] === 'response.done' || event['type'] === 'response.completed') {
    const status = record(event['response'])?.['status']
    const type = success(event) ? 'response.completed'
      : status === 'incomplete' || status === 'cancelled' ? 'response.incomplete' : 'response.failed'
    return type === event['type'] ? event : { ...event, type }
  }
  if (event['type'] !== 'error') return event
  const error = record(event['error'])
  if (error === undefined) return event
  return { ...event, code: event['code'] ?? error['code'], message: event['message'] ?? error['message'] }
}

function deferredEvent(type: unknown): boolean {
  return type === 'response.created' || type === 'response.in_progress' ||
    controlEvent(type)
}

function controlEvent(type: unknown): boolean {
  return type === 'response.metadata' || type === 'codex.response.metadata' || type === 'codex.rate_limits'
}

async function waitForRetry(deadline: number, signal: AbortSignal): Promise<void> {
  let remaining = deadline - performance.now()
  while (remaining > 0) {
    await sleep(Math.min(Math.ceil(remaining), MAX_TIMER_MS), undefined, { signal })
    remaining = deadline - performance.now()
  }
}

function retryDelay(failures: number): number {
  return Math.floor(200 * (2 ** (failures - 1)) * (0.9 + Math.random() * 0.2))
}

async function awaitStartup(pending: Promise<void> | undefined, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  if (pending === undefined) return
  let onAbort: () => void = () => undefined
  try {
    await Promise.race([pending, new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason)
      signal.addEventListener('abort', onAbort, { once: true })
    })])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
  signal.throwIfAborted()
}

function success(event: JsonRecord): boolean {
  const type = event['type']
  const status = record(event['response'])?.['status']
  return (type === 'response.completed' || type === 'response.done') && (status === undefined || status === 'completed')
}

function terminal(type: unknown): boolean {
  return type === 'response.completed' || type === 'response.done' ||
    type === 'error' || type === 'response.failed' || type === 'response.incomplete'
}

function waitForOpen(socket: WebSocket, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  if (socket.readyState === 1) return Promise.resolve()
  if (socket.readyState > 1) return Promise.reject(new SocketFailure('Codex WebSocket connection failed', 'retry'))
  return new Promise((resolve, reject) => {
    const clean = (): void => {
      socket.removeEventListener('open', opened)
      socket.removeEventListener('close', failed)
      socket.removeEventListener('error', failed)
      signal.removeEventListener('abort', aborted)
    }
    const opened = (): void => { clean(); resolve() }
    const failed = (): void => { clean(); reject(new SocketFailure('Codex WebSocket connection failed', 'retry')) }
    const aborted = (): void => { clean(); reject(signal.reason) }
    socket.addEventListener('open', opened, { once: true })
    socket.addEventListener('close', failed, { once: true })
    socket.addEventListener('error', failed, { once: true })
    signal.addEventListener('abort', aborted, { once: true })
  })
}

function frames(socket: WebSocket, signal: AbortSignal, idleMs: number): ReadableStream<JsonRecord> {
  let clean: () => void = () => undefined
  return new ReadableStream({
    start(controller) {
      let timer: ReturnType<typeof setTimeout>
      clean = () => {
        clearTimeout(timer)
        socket.removeEventListener('message', message)
        socket.removeEventListener('close', closed)
        socket.removeEventListener('error', closed)
        signal.removeEventListener('abort', aborted)
      }
      const fail = (error: unknown): void => { clean(); controller.error(error) }
      let receivedText = false
      const closed = (event: Event): void => {
        const code = 'code' in event ? event.code : undefined
        const tooLarge = code === 1009 && !receivedText
        fail(new SocketFailure(
          tooLarge ? 'Codex WebSocket message was too large' : 'Codex WebSocket closed before its response completed',
          tooLarge ? 'fallback' : 'retry',
        ))
      }
      const aborted = (): void => fail(signal.reason)
      const reset = (): void => {
        clearTimeout(timer)
        timer = setTimeout(() => fail(new SocketFailure('Codex WebSocket response timed out', 'retry')), idleMs)
        timer.unref()
      }
      const message = ({ data }: { readonly data: unknown }): void => {
        if (typeof data !== 'string') {
          fail(new SocketFailure('Codex WebSocket sent an unexpected binary event', 'retry'))
          return
        }
        receivedText = true
        reset()
        let event: JsonRecord | undefined
        try { event = record(JSON.parse(data)) } catch { /* Skip malformed text like Codex. */ }
        if (typeof event?.['type'] !== 'string') return
        if (event['type'] === 'error' && !hasReportedError(event)) return
        controller.enqueue(event)
        if (terminal(event['type'])) { clean(); controller.close() }
      }
      socket.binaryType = 'arraybuffer'
      socket.addEventListener('message', message)
      socket.addEventListener('close', closed)
      socket.addEventListener('error', closed)
      signal.addEventListener('abort', aborted, { once: true })
      reset()
      if (signal.aborted) aborted()
    },
    cancel() { clean() },
  })
}

/** An instance belongs to one plugin installation. Cached sockets never cross auth or proxy routes. */
export class CodexResponsesWebSocket {
  private readonly cached = new Map<string, SocketEntry>()
  private readonly active = new Set<SocketEntry>()
  private readonly httpFallback = new Map<string, string>()
  private readonly retryStates = new Map<string, SocketRetryState>()
  private readonly startup = new Map<string, Promise<void>>()
  private readonly sessions = new Map<string, AbortController>()
  private lifecycle = new AbortController()
  private dispatcher: Dispatcher | undefined
  private disposed = false

  constructor(
    private readonly connect?: ConnectCodexWebSocket,
    private readonly getDispatcher?: () => Dispatcher | undefined,
  ) {}

  dispose(): void {
    this.disposed = true
    this.reset()
  }

  reset(): void {
    this.lifecycle.abort(new Error('Codex WebSocket runtime reset because the account or connection changed'))
    this.lifecycle = new AbortController()
    this.sessions.clear()
    this.startup.clear()
    this.httpFallback.clear()
    this.retryStates.clear()
    for (const entry of this.active) this.close(entry)
  }

  endSession(sessionId: string): void {
    this.sessions.get(sessionId)?.abort(new DOMException('Codex session closed', 'AbortError'))
    this.sessions.delete(sessionId)
    this.startup.delete(sessionId)
    this.httpFallback.delete(sessionId)
    this.retryStates.delete(sessionId)
    for (const entry of this.active) if (entry.sessionId === sessionId) this.close(entry)
  }

  takeStreamRetry(sessionId: string, retryScope: string): boolean {
    const state = this.retryStates.get(sessionId)
    if (state?.scope !== retryScope || state.streamRetry !== true) return false
    delete state.streamRetry
    return true
  }

  async prewarm(request: CodexSocketRequest, mode: 'connect' | 'generate', reuseResponse = true): Promise<void> {
    const sessionId = request.sessionId
    if (this.disposed || sessionId === undefined) return
    const signal = this.signal(request)
    const previous = this.startup.get(sessionId)
    if (previous !== undefined) {
      try { await awaitStartup(previous, signal) } catch { return }
      if (mode === 'connect') return
    }
    if (signal.aborted) return
    const prepared = this.prepare(request, signal)
    if (prepared === undefined || this.httpFallback.get(sessionId) === prepared.owner) return
    const task = this.startupRequest(request, prepared, mode, reuseResponse)
    this.startup.set(sessionId, task)
    try {
      await task
    } finally {
      if (this.startup.get(sessionId) === task) this.startup.delete(sessionId)
    }
  }

  async fetch(request: CodexSocketRequest): Promise<Response | undefined> {
    if (this.disposed) return undefined
    const signal = this.signal(request)
    if (request.sessionId !== undefined) await awaitStartup(this.startup.get(request.sessionId), signal)
    const prepared = this.prepare(request, signal)
    if (prepared === undefined) return undefined
    const initialSignal = request.init.signal ?? request.signal
    const retryState = this.retryState(request, prepared)
    if (retryState.deadline !== undefined) await waitForRetry(retryState.deadline, prepared.signal)

    while (true) {
      initialSignal?.throwIfAborted()
      signal.throwIfAborted()
      if (this.usesHttp(request, prepared)) return undefined
      let entry: SocketEntry | undefined
      let reader: ReadableStreamDefaultReader<JsonRecord> | undefined
      try {
        entry = await this.open(request, prepared)
        const payload = request.reuseContext === false ? prepared.body : continuationPayload(prepared.body, entry.previous)
        reader = this.send(entry, payload, request, prepared)
        const prefix: JsonRecord[] = []
        while (true) {
          const event = (await reader.read()).value
          if (event === undefined) throw new SocketFailure('Codex WebSocket sent no response', 'retry')
          request.onEvent(event)
          const failure = eventFailure(event)
          if (failure !== undefined) throw failure
          if (!controlEvent(event['type'])) prefix.push(event)
          if (!deferredEvent(event['type'])) break
        }
        return this.response(request, prepared, entry, reader, prefix, retryState)
      } catch (error: unknown) {
        if (reader !== undefined) void reader.cancel().catch(() => undefined)
        if (entry !== undefined) this.close(entry)
        initialSignal?.throwIfAborted()
        signal.throwIfAborted()
        if (!(error instanceof SocketFailure)) throw error
        if (error.action === 'terminal' && error.status !== undefined) {
          const headers = new Headers(error.headers)
          headers.delete('content-length')
          headers.delete('content-encoding')
          headers.set('content-type', 'application/json')
          return new Response(error.status === 304 ? null : JSON.stringify({ error: { message: error.message } }), {
            status: error.status, headers,
          })
        }
        if (this.retryExceeded(request, retryState, error)) {
          if (error.deadline !== undefined) await waitForRetry(error.deadline, signal)
          signal.throwIfAborted()
          this.useHttp(request, prepared)
          return undefined
        }
        await waitForRetry(error.deadline ?? performance.now() + retryDelay(retryState.failures), signal)
      }
    }
  }

  private retryState(request: CodexSocketRequest, prepared: PreparedSocket): SocketRetryState {
    const sessionId = request.sessionId
    if (sessionId === undefined || request.retryScope === undefined) return { owner: prepared.owner, failures: 0 }
    const previous = this.retryStates.get(sessionId)
    if (previous?.scope === request.retryScope && previous.owner === prepared.owner) return previous
    const next = { scope: request.retryScope, owner: prepared.owner, failures: 0 }
    this.retryStates.set(sessionId, next)
    return next
  }

  private retryExceeded(request: CodexSocketRequest, state: SocketRetryState, error: SocketFailure): boolean {
    // A deadline still applies when the retry must switch transport.
    if (error.deadline !== undefined) state.deadline = error.deadline
    else delete state.deadline
    const exhausted = state.failures >= (request.maxRetries ?? STREAM_RETRIES)
    state.failures += 1
    return error.action === 'fallback' || exhausted
  }

  private usesHttp(request: CodexSocketRequest, prepared: PreparedSocket): boolean {
    return request.sessionId !== undefined && this.httpFallback.get(request.sessionId) === prepared.owner
  }

  private useHttp(request: CodexSocketRequest, prepared: PreparedSocket): void {
    const sessionId = request.sessionId
    if (sessionId === undefined) return
    this.httpFallback.set(sessionId, prepared.owner)
    const entry = this.cached.get(sessionId)
    if (entry !== undefined && entry.key === prepared.connectionKey) this.close(entry)
  }

  private signal(request: CodexSocketRequest): AbortSignal {
    const signals = [this.lifecycle.signal]
    const caller = request.signal ?? request.init.signal
    if (caller != null) signals.push(caller)
    if (request.sessionId !== undefined) {
      let session = this.sessions.get(request.sessionId)
      if (session === undefined) {
        session = new AbortController()
        this.sessions.set(request.sessionId, session)
      }
      signals.push(session.signal)
    }
    return AbortSignal.any(signals)
  }

  private prepare(request: CodexSocketRequest, signal: AbortSignal): PreparedSocket | undefined {
    if (this.disposed) return undefined
    const source = new Headers(request.init.headers)
    const body = decodeRequest(request.init, source)
    const auth = source.get('authorization')
    if (body === undefined || auth === null || body['store'] !== false) return undefined
    // Token rotation renews the connection, while the authenticated account owns transport fallback.
    const account = source.get('chatgpt-account-id')
    const owner = createHash('sha256').update(JSON.stringify([request.endpoint, account ?? auth])).digest('hex')
    const connectionKey = createHash('sha256').update(JSON.stringify([owner, auth])).digest('hex')
    const dispatcher = this.getDispatcher?.() ?? getGlobalDispatcher()
    if (this.dispatcher !== dispatcher) {
      for (const entry of this.active) {
        if (!entry.busy) this.close(entry)
      }
      this.cached.clear()
      this.dispatcher = dispatcher
    }
    const lite = source.get(LITE_HEADER) === 'true'
    for (const name of ['accept', 'content-type', 'content-encoding', 'content-length', TURN_STATE, LITE_HEADER]) {
      source.delete(name)
    }
    source.set('openai-beta', 'responses_websockets=2026-02-06')
    return {
      body, source, dispatcher, connectionKey, owner, lite, signal,
      idleMs: request.idleTimeout !== undefined && request.idleTimeout > 0 ? request.idleTimeout : STREAM_IDLE_MS,
    }
  }

  private async open(request: CodexSocketRequest, prepared: PreparedSocket): Promise<SocketEntry> {
    prepared.signal.throwIfAborted()
    const sessionId = request.sessionId
    let prior = sessionId === undefined ? undefined : this.cached.get(sessionId)
    if (prior !== undefined && (prior.key !== prepared.connectionKey || (!prior.busy && prior.socket.readyState !== 1))) {
      this.close(prior)
      prior = undefined
    }
    if (prior !== undefined && !prior.busy) {
      prior.busy = true
      return prior
    }

    let maxMessageBytes: number | undefined
    let handshakeFailure: SocketFailure | undefined
    const connector = this.connect ?? makeConnector(prepared.dispatcher)
    const socket = connector(
      request.endpoint.replace(/^https:/u, 'wss:'),
      prepared.source,
      (headers) => {
        const header = headers.get('x-codex-websocket-max-message-bytes')
        if (header !== null && /^\d+$/u.test(header) && Number.isSafeInteger(Number(header))) {
          maxMessageBytes = Number(header)
        }
        request.onUpgrade(headers)
      },
      (status, headers) => {
        const action = status === 426 ? 'fallback' : retryableStatus(status) ? 'retry' : 'terminal'
        handshakeFailure = new SocketFailure('Codex WebSocket upgrade failed with HTTP ' + status, action, retryDeadline(headers), status, headers)
      },
    )

    const entry: SocketEntry = {
      socket, key: prepared.connectionKey, busy: true, previous: undefined,
      ...sessionId === undefined ? {} : { sessionId },
    }
    this.active.add(entry)
    if (sessionId !== undefined && prior === undefined) this.cached.set(sessionId, entry)
    socket.addEventListener('close', () => this.close(entry), { once: true })

    const connectMs = request.connectionTimeout !== undefined && request.connectionTimeout > 0
      ? request.connectionTimeout : CONNECT_TIMEOUT_MS
    const timeout = AbortSignal.timeout(connectMs)
    try {
      if (handshakeFailure !== undefined) throw handshakeFailure
      await waitForOpen(socket, AbortSignal.any([
        timeout, prepared.signal,
        ...request.init.signal == null ? [] : [request.init.signal],
      ]))
      prepared.signal.throwIfAborted()
    } catch (error: unknown) {
      this.close(entry)
      if (handshakeFailure !== undefined) throw handshakeFailure
      if (timeout.aborted) throw new SocketFailure('Codex WebSocket connection timed out', 'retry')
      throw error
    }
    if (maxMessageBytes !== undefined) entry.maxMessageBytes = maxMessageBytes
    return entry
  }

  private async startupRequest(
    request: CodexSocketRequest,
    prepared: PreparedSocket,
    mode: 'connect' | 'generate',
    reuseResponse: boolean,
  ): Promise<void> {
    let entry: SocketEntry | undefined
    let reader: ReadableStreamDefaultReader<JsonRecord> | undefined
    try {
      entry = await this.open(request, prepared)
      if (mode === 'generate' && entry.previous === undefined) {
        reader = this.send(entry, { ...prepared.body, generate: false }, request, prepared)
        while (true) {
          const event = (await reader.read()).value
          if (event === undefined) throw new SocketFailure('Codex WebSocket warm-up did not complete', 'retry')
          request.onEvent(event)
          if (!terminal(event['type'])) continue
          if (!success(event)) throw eventFailure(event) ?? new SocketFailure('Codex WebSocket warm-up failed', 'terminal')
          const responseId = record(event['response'])?.['id']
          if (reuseResponse && typeof responseId === 'string' && responseId.length > 0) {
            entry.previous = { body: prepared.body, responseId, output: [] }
          }
          break
        }
      }
      entry.busy = false
    } catch (error: unknown) {
      if (entry !== undefined) this.close(entry)
      if (!prepared.signal.aborted && error instanceof SocketFailure && error.action === 'fallback') {
        if (error.deadline !== undefined) await waitForRetry(error.deadline, prepared.signal).catch(() => undefined)
        if (!prepared.signal.aborted) this.useHttp(request, prepared)
      }
      // Startup is opportunistic. The generation gets its own retry budget.
    } finally {
      if (reader !== undefined) void reader.cancel().catch(() => undefined)
    }
  }

  private response(
    request: CodexSocketRequest,
    prepared: PreparedSocket,
    entry: SocketEntry,
    reader: ReadableStreamDefaultReader<JsonRecord>,
    prefix: JsonRecord[],
    retryState: SocketRetryState,
  ): Response {
    const output: unknown[] = []
    const close = (): void => this.close(entry)
    const onFailure = (error: SocketFailure): Error => {
      if (entry.sessionId !== undefined && this.retryStates.get(entry.sessionId) === retryState
          && !prepared.signal.aborted) {
        retryState.streamRetry = true
        if (this.retryExceeded(request, retryState, error)) {
          this.useHttp(request, prepared)
        } else if (retryState.deadline === undefined) {
          retryState.deadline = performance.now() + retryDelay(retryState.failures)
        }
      }
      return retryError(error)
    }
    const complete = (event: JsonRecord): void => {
      const response = record(event['response'])
      const id = response?.['id']
      if (success(event) && typeof id === 'string' && id.length > 0
          && entry.sessionId !== undefined && this.cached.get(entry.sessionId) === entry
          && entry.socket.readyState === 1 && !prepared.signal.aborted) {
        const finalOutput = response?.['output']
        entry.previous = request.reuseContext === false ? undefined : {
          body: prepared.body, responseId: id,
          output: output.length === 0 && Array.isArray(finalOutput) ? finalOutput : output,
        }
        entry.busy = false
        retryState.failures = 0
        delete retryState.deadline
        delete retryState.streamRetry
      } else {
        close()
      }
    }
    return new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          let event = prefix.shift()
          while (event === undefined) {
            event = (await reader.read()).value
            if (event === undefined) throw new SocketFailure('Codex WebSocket ended before its terminal response', 'retry')
            request.onEvent(event)
            if (controlEvent(event['type'])) event = undefined
          }
          const failure = eventFailure(event)
          if (failure !== undefined) throw failure
          if (event['type'] === 'response.output_item.done') output.push(event['item'])
          if (terminal(event['type'])) complete(event)
          controller.enqueue(encoder.encode('data: ' + JSON.stringify(piEvent(event)) + '\n\n'))
          if (terminal(event['type'])) controller.close()
        } catch (error: unknown) {
          close()
          controller.error(error instanceof SocketFailure ? onFailure(error) : error)
        }
      },
      cancel() {
        void reader.cancel().catch(() => undefined)
        close()
      },
    }), { headers: { 'content-type': 'text/event-stream' } })
  }

  private send(
    entry: SocketEntry,
    payload: JsonRecord,
    request: CodexSocketRequest,
    prepared: PreparedSocket,
  ): ReadableStreamDefaultReader<JsonRecord> {
    const { model, stream, service_tier, previous_response_id, input, client_metadata, ...rest } = payload
    const turnState = request.turnState()
    const metadata = {
      ...record(client_metadata),
      ...prepared.lite ? { [LITE_METADATA]: 'true' } : {},
      ...turnState === undefined ? {} : { [TURN_STATE]: turnState },
      'x-codex-ws-stream-request-start-ms': String(Date.now()),
    }
    const message = JSON.stringify({
      type: 'response.create',
      model, stream, service_tier, previous_response_id, input,
      ...rest,
      client_metadata: metadata,
    })
    if (entry.maxMessageBytes !== undefined && Buffer.byteLength(message) > entry.maxMessageBytes) {
      throw new SocketFailure('Codex WebSocket message was too large', 'fallback')
    }
    const reader = frames(entry.socket, prepared.signal, prepared.idleMs).getReader()
    try {
      entry.socket.send(message)
      return reader
    } catch (error: unknown) {
      void reader.cancel().catch(() => undefined)
      throw new SocketFailure(error instanceof Error ? error.message : 'Codex WebSocket send failed', 'retry')
    }
  }

  private close(entry: SocketEntry): void {
    if (!this.active.delete(entry)) return
    if (entry.sessionId !== undefined && this.cached.get(entry.sessionId) === entry) this.cached.delete(entry.sessionId)
    try { entry.socket.close(1000) } catch { /* Already closed. */ }
  }
}
