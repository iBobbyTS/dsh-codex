import { OPENAI_CODEX_USAGE_EVENTS_PATH } from '../auth-paths.ts'

const listeners = new Set<() => void>()
let events: EventSource | undefined

/** Share one same-origin invalidation stream between Settings and all composers. */
export function subscribeOpenAICodexUsage(listener: () => void): () => void {
  if (typeof EventSource === 'undefined') return () => undefined
  listeners.add(listener)
  if (events === undefined) {
    events = new EventSource(OPENAI_CODEX_USAGE_EVENTS_PATH)
    events.onmessage = event => {
      if (event.data === 'changed') for (const notify of listeners) notify()
    }
  }
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) {
      events?.close()
      events = undefined
    }
  }
}
