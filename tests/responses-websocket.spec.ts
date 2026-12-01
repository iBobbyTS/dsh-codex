import { once } from 'node:events'
import { createServer } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
import type { WebSocket } from 'undici'
import { CodexResponsesWebSocket } from '../src/responses-websocket.ts'
import type { CodexSocketRequest } from '../src/responses-websocket.ts'

function request(endpoint: string, sessionId: string): CodexSocketRequest {
  return {
    endpoint, sessionId,
    init: {
      method: 'POST',
      headers: { authorization: 'Bearer local-test-token', 'chatgpt-account-id': 'test-account' },
      body: JSON.stringify({ model: 'test-model', store: false, stream: true, input: [] }),
    },
    onUpgrade: vi.fn(),
    onEvent: vi.fn(),
    turnState: () => undefined,
  }
}

async function refusingUpgrade(status: 401 | 426) {
  const requests: string[] = []
  const line = status === 401 ? '401 Unauthorized' : '426 Upgrade Required'
  const auth = status === 401 ? 'WWW-Authenticate: Bearer\r\n' : ''
  const server = createServer()
  server.on('upgrade', (req, socket) => {
    requests.push(req.url ?? '')
    socket.end('HTTP/1.1 ' + line + '\r\nConnection: close\r\nContent-Length: 0\r\n' + auth + '\r\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Missing test server address')
  return {
    endpoint: 'http://127.0.0.1:' + address.port + '/responses',
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  }
}

class TestSocket extends EventTarget {
  readyState = 0
  binaryType = 'arraybuffer'
  send = vi.fn<(data: string) => void>()

  open(): void {
    this.readyState = 1
    this.dispatchEvent(new Event('open'))
  }

  close(): void {
    if (this.readyState === 3) return
    this.readyState = 3
    this.dispatchEvent(new Event('close'))
  }

  emit(data: object): void {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) }))
  }
}

describe('Codex WebSocket transport', () => {
  it('observes a real Undici HTTP 426 handshake and falls back for that session only', async () => {
    const server = await refusingUpgrade(426)
    const transport = new CodexResponsesWebSocket()
    try {
      await expect(transport.fetch(request(server.endpoint, 'first'))).resolves.toBeUndefined()
      await expect(transport.fetch(request(server.endpoint, 'first'))).resolves.toBeUndefined()
      await expect(transport.fetch(request(server.endpoint, 'second'))).resolves.toBeUndefined()
      expect(server.requests).toEqual(['/responses', '/responses'])
    } finally {
      transport.dispose()
      await server.close()
    }
  })

  it('surfaces real HTTP 401 upgrade failures to credential recovery', async () => {
    const server = await refusingUpgrade(401)
    const transport = new CodexResponsesWebSocket()
    try {
      const attempt = request(server.endpoint, 'session')
      const first = await transport.fetch(attempt)
      expect(first?.status).toBe(401)
      expect(first?.headers.get('www-authenticate')).toBe('Bearer')
      expect((await transport.fetch(attempt))?.status).toBe(401)
      expect(server.requests).toHaveLength(2)
    } finally {
      transport.dispose()
      await server.close()
    }
  })

  it.each(['reset', 'endSession', 'dispose'] as const)('cancels pending startup and generation on %s', async (operation) => {
    const socket = new TestSocket()
    const connect = vi.fn(() => socket as unknown as WebSocket)
    const transport = new CodexResponsesWebSocket(connect)
    const attempt = request('https://invalid.test/responses', 'session')
    const warmup = transport.prewarm(attempt, 'generate')
    const generation = expect(transport.fetch(attempt)).rejects.toThrow()
    transport[operation]('session')
    try {
      await warmup
      await generation
      expect(connect).toHaveBeenCalledOnce()
      expect(socket.send).not.toHaveBeenCalled()
      expect(socket.readyState).toBe(3)
    } finally {
      transport.dispose()
    }
  })

  it('offers one Harness retry after emitted output and applies the exhausted budget', async () => {
    const connect = vi.fn(() => {
      const socket = new TestSocket()
      socket.send.mockImplementation(() => queueMicrotask(() => {
        socket.emit({ type: 'response.created', response: { id: 'resp_partial' } })
        socket.emit({ type: 'response.output_text.delta', delta: 'partial' })
        socket.emit({ type: 'error', status: 503, error: { code: 'server_error' } })
      }))
      queueMicrotask(() => socket.open())
      return socket as unknown as WebSocket
    })
    const transport = new CodexResponsesWebSocket(connect)
    const attempt = { ...request('https://invalid.test/responses', 'session'), retryScope: '0:0', maxRetries: 0 }
    try {
      const response = await transport.fetch(attempt)
      const reader = response?.body?.getReader()
      expect(await reader?.read()).toMatchObject({ done: false })
      expect(await reader?.read()).toMatchObject({ done: false })
      await expect(reader?.read()).rejects.toThrow('WebSocket connection failed')
      expect(transport.takeStreamRetry('session', '0:0')).toBe(true)
      expect(transport.takeStreamRetry('session', '0:0')).toBe(false)
      await expect(transport.fetch(attempt)).resolves.toBeUndefined()
      expect(connect).toHaveBeenCalledOnce()
    } finally {
      transport.dispose()
    }
  })
})
