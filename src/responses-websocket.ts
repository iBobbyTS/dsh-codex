/** Codex WebSocket frames are exposed as SSE so pi-ai keeps parsing assistant output. */

import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { zstdDecompressSync } from 'node:zlib'
import { getGlobalDispatcher, WebSocket } from 'undici'
import type { Dispatcher } from 'undici'

type JsonRecord = Record<string, unknown>
type Connect = (url: string, headers: Headers, onUpgrade: (headers: Headers) => void) => WebSocket

const IDLE_MS = 60_000
const MAX_AGE_MS = 55 * 60_000
const MAX_SESSIONS = 32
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
  readonly openedAt: number
  busy: boolean
  timer: ReturnType<typeof setTimeout> | undefined
  previous: Continuation | undefined
}

interface SocketRequest {
  readonly endpoint: string
  readonly init: RequestInit
  readonly sessionId?: string
  readonly signal?: AbortSignal
  readonly connectionTimeout?: number
  readonly idleTimeout?: number
  readonly onUpgrade: (headers: Headers) => void
  readonly onEvent: (event: JsonRecord) => void
  readonly turnState: () => string | undefined
  readonly registerCompletion: (settle: (id: string | undefined, output: readonly unknown[]) => void) => void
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

function makeConnector(dispatcher: Dispatcher): Connect {
  return (url, headers, onUpgrade) => {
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
          const member: unknown = Reflect.get(target, property)
          return typeof member === 'function' ? member.bind(target) : member
        },
      }))),
    })
  }
}

function withoutInput(body: JsonRecord): JsonRecord {
  const { input: _input, ...rest } = body
  return rest
}

function continuationPayload(body: JsonRecord, previous: Continuation | undefined): JsonRecord {
  if (previous === undefined || !isDeepStrictEqual(withoutInput(body), withoutInput(previous.body))) return body
  if (!Array.isArray(body['input']) || !Array.isArray(previous.body['input'])) return body
  const prefix = [...previous.body['input'], ...previous.output]
  if (!isDeepStrictEqual(body['input'].slice(0, prefix.length), prefix)) return body
  return { ...body, previous_response_id: previous.responseId, input: body['input'].slice(prefix.length) }
}

function eventCode(event: JsonRecord): unknown {
  return event['code'] ?? record(event['error'])?.['code'] ?? record(record(event['response'])?.['error'])?.['code']
}

function success(type: unknown): boolean {
  return type === 'response.completed' || type === 'response.done'
}

function terminal(type: unknown): boolean {
  return success(type) || type === 'error' || type === 'response.failed' || type === 'response.incomplete'
}

function waitForOpen(socket: WebSocket, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  if (socket.readyState === 1) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const clean = (): void => {
      socket.removeEventListener('open', opened)
      socket.removeEventListener('close', failed)
      socket.removeEventListener('error', failed)
      signal.removeEventListener('abort', aborted)
    }
    const opened = (): void => { clean(); resolve() }
    const failed = (): void => { clean(); reject(new Error('Codex WebSocket connection failed')) }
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
      const closed = (): void => fail(new Error('Codex WebSocket closed before its response completed'))
      const aborted = (): void => fail(signal.reason)
      const reset = (): void => {
        clearTimeout(timer)
        timer = setTimeout(() => fail(new Error('Codex WebSocket response timed out')), idleMs)
        timer.unref()
      }
      const message = ({ data }: { readonly data: unknown }): void => {
        try {
          const text = typeof data === 'string' ? data : new TextDecoder().decode(data as ArrayBuffer)
          const event = record(JSON.parse(text))
          if (event === undefined) throw new Error('Codex WebSocket sent an invalid event')
          controller.enqueue(event)
          if (terminal(event['type'])) { clean(); controller.close() } else reset()
        } catch (error: unknown) {
          fail(error)
        }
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
  private dispatcher: Dispatcher | undefined
  private disposed = false

  constructor(
    private readonly connect?: Connect,
    private readonly getDispatcher?: () => Dispatcher | undefined,
  ) {}

  dispose(): void {
    this.disposed = true
    this.reset()
  }

  reset(): void {
    for (const entry of this.active) this.close(entry)
  }

  async fetch(request: SocketRequest): Promise<Response | undefined> {
    if (this.disposed) return undefined
    const source = new Headers(request.init.headers)
    const body = decodeRequest(request.init, source)
    const auth = source.get('authorization')
    if (body === undefined || auth === null || body['store'] !== false) return undefined
    const key = createHash('sha256')
      .update(JSON.stringify([request.endpoint, auth, source.get('chatgpt-account-id'), body['model']]))
      .digest('hex')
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

    const initialSignal = request.init.signal ?? request.signal
    const streamSignal = request.signal ?? initialSignal ?? new AbortController().signal
    const idleMs = request.idleTimeout !== undefined && request.idleTimeout > 0 ? request.idleTimeout : IDLE_MS
    let entry = request.sessionId === undefined ? undefined : this.cached.get(request.sessionId)
    if (entry !== undefined && !entry.busy && (entry.key !== key || entry.socket.readyState !== 1 || Date.now() - entry.openedAt > MAX_AGE_MS)) {
      this.close(entry)
      entry = undefined
    }
    if (entry?.busy === true) entry = undefined
    let reader: ReadableStreamDefaultReader<JsonRecord> | undefined
    try {
      let warmed: Continuation | undefined
      if (entry === undefined) {
        const connect = this.connect ?? makeConnector(dispatcher)
        const socket = connect(request.endpoint.replace(/^https:/u, 'wss:'), source, request.onUpgrade)
        const opened: SocketEntry = {
          socket, key, openedAt: Date.now(), busy: true, timer: undefined, previous: undefined,
          ...request.sessionId === undefined ? {} : { sessionId: request.sessionId },
        }
        entry = opened
        this.active.add(opened)
        socket.addEventListener('close', () => this.close(opened), { once: true })
        if (request.sessionId !== undefined && !this.cached.has(request.sessionId) && this.cached.size < MAX_SESSIONS) {
          this.cached.set(request.sessionId, entry)
        }
        const connectMs = request.connectionTimeout !== undefined && request.connectionTimeout > 0 ? request.connectionTimeout : 5_000
        const timeout = AbortSignal.timeout(connectMs)
        await waitForOpen(socket, initialSignal === undefined ? timeout : AbortSignal.any([timeout, initialSignal]))
        if (request.sessionId !== undefined) {
          const warmTimeout = AbortSignal.timeout(5_000)
          reader = frames(socket, AbortSignal.any(initialSignal === undefined ? [warmTimeout] : [warmTimeout, initialSignal]), idleMs).getReader()
          this.send(entry.socket, { ...body, generate: false }, lite, request.turnState())
          while (true) {
            const event = (await reader.read()).value
            if (event === undefined) throw new Error('Codex WebSocket warm-up did not complete')
            request.onEvent(event)
            if (!terminal(event['type'])) continue
            if (!success(event['type'])) throw new Error('Codex WebSocket warm-up failed')
            const responseId = record(event['response'])?.['id']
            if (typeof responseId === 'string' && responseId.length > 0) warmed = { body, responseId, output: [] }
            reader = undefined
            break
          }
        }
      } else {
        clearTimeout(entry.timer)
        entry.busy = true
      }

      const send = (payload: JsonRecord): ReadableStreamDefaultReader<JsonRecord> => {
        const next = frames(entry!.socket, streamSignal, idleMs).getReader()
        try {
          this.send(entry!.socket, payload, lite, request.turnState())
          return next
        } catch (error: unknown) {
          void next.cancel().catch(() => undefined)
          throw error
        }
      }
      const payload = continuationPayload(body, warmed ?? entry.previous)
      const firstEvent = async (source: ReadableStreamDefaultReader<JsonRecord>): Promise<JsonRecord> => {
        while (true) {
          const event = (await source.read()).value
          if (event === undefined) throw new Error('Codex WebSocket sent no response')
          request.onEvent(event)
          if (event['type'] !== 'response.metadata' && event['type'] !== 'codex.rate_limits') return event
        }
      }
      reader = send(payload)
      let first: JsonRecord | undefined = await firstEvent(reader)
      if (payload !== body && eventCode(first) === 'previous_response_not_found') {
        void reader.cancel().catch(() => undefined)
        entry.previous = undefined
        reader = send(body)
        first = await firstEvent(reader)
      }
      if (eventCode(first) === 'websocket_connection_limit_reached') throw new Error('Codex WebSocket connection expired')

      const socketEntry = entry
      const eventReader = reader
      request.registerCompletion((id, output) => {
        if (id === undefined || streamSignal.aborted || this.cached.get(socketEntry.sessionId ?? '') !== socketEntry || socketEntry.socket.readyState !== 1) {
          this.close(socketEntry)
          return
        }
        // Pi-ai's replay items may contain undefined fields that are absent on the wire.
        socketEntry.previous = { body, responseId: id, output: JSON.parse(JSON.stringify(output)) as unknown[] }
        socketEntry.busy = false
        socketEntry.timer = setTimeout(() => this.close(socketEntry), IDLE_MS)
        socketEntry.timer.unref()
      })
      return new Response(new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            let event: JsonRecord
            if (first !== undefined) {
              event = first
              first = undefined
            } else {
              const next = (await eventReader.read()).value
              if (next === undefined) throw new Error('Codex WebSocket ended before its terminal response')
              event = next
              request.onEvent(event)
            }
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
            if (terminal(event['type'])) controller.close()
          } catch (error: unknown) {
            controller.error(error)
          }
        },
        cancel: () => {
          void eventReader.cancel().catch(() => undefined)
          this.close(socketEntry)
        },
      }), { headers: { 'content-type': 'text/event-stream' } })
    } catch {
      if (reader !== undefined) void reader.cancel().catch(() => undefined)
      if (entry !== undefined) this.close(entry)
      initialSignal?.throwIfAborted()
      streamSignal.throwIfAborted()
      return undefined
    }
  }

  private send(socket: WebSocket, payload: JsonRecord, lite: boolean, turnState: string | undefined): void {
    const metadata = {
      ...record(payload['client_metadata']),
      ...lite ? { [LITE_METADATA]: 'true' } : {},
      ...turnState === undefined ? {} : { [TURN_STATE]: turnState },
    }
    socket.send(JSON.stringify({
      ...payload,
      type: 'response.create',
      ...Object.keys(metadata).length === 0 ? {} : { client_metadata: metadata },
    }))
  }

  private close(entry: SocketEntry): void {
    clearTimeout(entry.timer)
    if (!this.active.delete(entry)) return
    if (entry.sessionId !== undefined && this.cached.get(entry.sessionId) === entry) this.cached.delete(entry.sessionId)
    try { entry.socket.close(1000) } catch { /* Already closed. */ }
  }
}
