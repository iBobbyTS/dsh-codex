import { createHash } from 'node:crypto'
import { createModels } from '@earendil-works/pi-ai'
import type { Credential } from '@earendil-works/pi-ai'
import { openaiCodexProvider } from './oauth-provider.ts'
import { OPENAI_CODEX_PROVIDER } from './store.ts'
import type { OpenAICodexCredentialStore } from './store.ts'
import { OPENAI_CODEX_USAGE_URL } from './usage.ts'

const CHECK_TIMEOUT_MS = 5_000
const VALID_FOR_MS = 60_000
const RETRY_AFTER_MS = 5_000

function account(credential: Credential | undefined) {
  if (credential?.type !== 'oauth' || typeof credential.accountId !== 'string' || credential.accountId.length === 0) return undefined
  return {
    id: credential.accountId,
    access: credential.access,
    expires: credential.expires,
    key: createHash('sha256').update(credential.accountId).update('\0').update(credential.access).digest('hex'),
  }
}

type Account = NonNullable<ReturnType<typeof account>>

async function waitForCheck(check: Promise<boolean>, signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted()
  let stop: () => void = () => undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    stop = () => reject(signal.reason)
    signal.addEventListener('abort', stop, { once: true })
  })
  try { return await Promise.race([check, aborted]) } finally { signal.removeEventListener('abort', stop) }
}

/** Admit search only after this OAuth credential has authenticated with ChatGPT. */
export class WebRunReadiness {
  private readonly models: ReturnType<typeof createModels>
  private cached: { key: string; ready: boolean; until: number } | undefined
  private pending: { key: string; controller: AbortController; result: Promise<boolean> } | undefined

  constructor(
    private readonly credentials: OpenAICodexCredentialStore,
    private readonly fetch: typeof globalThis.fetch,
  ) {
    this.models = createModels({ credentials })
    this.models.setProvider(openaiCodexProvider(fetch))
  }

  readonly check = async (signal: AbortSignal): Promise<boolean> => {
    signal.throwIfAborted()
    const current = await this.readAccount()
    signal.throwIfAborted()
    if (current === undefined) {
      this.reset()
      return false
    }
    const now = Date.now()
    if (this.cached?.key === current.key && this.cached.until > now && (!this.cached.ready || current.expires > now)) {
      return this.cached.ready
    }
    if (this.pending?.key === current.key) return await waitForCheck(this.pending.result, signal)

    this.pending?.controller.abort()
    const controller = new AbortController()
    const result = this.probe(current, controller.signal).finally(() => {
      if (this.pending?.controller === controller) this.pending = undefined
    })
    this.pending = { key: current.key, controller, result }
    return await waitForCheck(result, signal)
  }

  /** Expire the current verification when the account changes or search rejects its credential. */
  reset(): void {
    this.pending?.controller.abort()
    this.pending = undefined
    this.cached = undefined
  }

  private async readAccount(): Promise<Account | undefined> {
    try { return account(await this.credentials.read(OPENAI_CODEX_PROVIDER)) } catch { return undefined }
  }

  private async probe(initial: Account, cancel: AbortSignal): Promise<boolean> {
    const signal = AbortSignal.any([cancel, AbortSignal.timeout(CHECK_TIMEOUT_MS)])
    let attempted = initial
    let ready = false
    try {
      const auth = await this.models.getAuth(OPENAI_CODEX_PROVIDER, { signal })
      const current = await this.readAccount()
      const access = auth?.auth.apiKey
      if (current?.id !== initial.id || access === undefined || current.access !== access || current.expires <= Date.now()) return false
      attempted = current
      signal.throwIfAborted()
      const response = await this.fetch(OPENAI_CODEX_USAGE_URL, {
        method: 'GET',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${access}`,
          'chatgpt-account-id': current.id,
          accept: 'application/json',
          'cache-control': 'no-store',
        },
        signal,
      })
      void response.body?.cancel().catch(() => undefined)
      ready = response.ok && !signal.aborted
    } catch {
      // Keep native search available if verification or OAuth refresh fails.
    }
    const latest = await this.readAccount()
    if (cancel.aborted || latest?.key !== attempted.key) return false
    const now = Date.now()
    ready = ready && attempted.expires > now
    this.cached = { key: attempted.key, ready, until: ready ? Math.min(attempted.expires, now + VALID_FOR_MS) : now + RETRY_AFTER_MS }
    return ready
  }
}
