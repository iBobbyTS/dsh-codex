import type { ConnectCodexWebSocket } from '../src/responses-websocket.ts'

/** Reject the handshake without sending requests to the real Codex backend. */
export function rejectWebSocketUpgrade(status: number): ConnectCodexWebSocket {
  return (_url, _headers, _onUpgrade, onHandshakeFailure) => {
    class RejectedSocket extends EventTarget {
      readyState = 0
      binaryType = 'arraybuffer'

      close(): void {
        this.readyState = 3
      }
    }
    const socket = new RejectedSocket()
    queueMicrotask(() => {
      onHandshakeFailure?.(status, new Headers())
      socket.dispatchEvent(new Event('error'))
    })
    return socket as unknown as ReturnType<ConnectCodexWebSocket>
  }
}
