import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OPENAI_CODEX_PROVIDER, OpenAICodexCredentialStore } from '../src/store.ts'
import { OPENAI_CODEX_USAGE_URL } from '../src/usage.ts'
import { WebRunReadiness } from '../src/web-run-readiness.ts'

let directory: string
let credentials: OpenAICodexCredentialStore

beforeEach(async () => {
  directory = await mkdtemp(join(await realpath(tmpdir()), 'dsh-web-run-readiness-'))
  credentials = new OpenAICodexCredentialStore(join(directory, 'auth.json'))
})

afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

async function signIn(store = credentials, access = 'access-1', accountId = 'account-1'): Promise<void> {
  await store.modify(OPENAI_CODEX_PROVIDER, async () => ({
    type: 'oauth',
    access,
    refresh: 'refresh-fixture',
    expires: Date.now() + 3_600_000,
    accountId,
  }))
}

function usageResponse(status = 200): Response {
  return Response.json({ rate_limit: null }, { status })
}

describe('Codex search account readiness', () => {
  it('skips remote verification while signed out', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
    const readiness = new WebRunReadiness(credentials, fetch)

    await expect(readiness.check(new AbortController().signal)).resolves.toBe(false)
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each([401, 403])('rejects a stored credential when the account check returns %i', async (status) => {
    await signIn()
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(usageResponse(status))
    const readiness = new WebRunReadiness(credentials, fetch)
    const signal = new AbortController().signal

    await expect(readiness.check(signal)).resolves.toBe(false)
    await expect(readiness.check(signal)).resolves.toBe(false)
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('shares a verification between callers and caches success for the verified credential', async () => {
    await signIn()
    const response = Promise.withResolvers<Response>()
    const fetch = vi.fn<typeof globalThis.fetch>().mockReturnValueOnce(response.promise)
    const readiness = new WebRunReadiness(credentials, fetch)
    const signal = new AbortController().signal

    const first = readiness.check(signal)
    const second = readiness.check(signal)
    await vi.waitFor(() => { expect(fetch).toHaveBeenCalledOnce() })
    const call = fetch.mock.calls[0]
    expect(call?.[0]).toBe(OPENAI_CODEX_USAGE_URL)
    expect(call?.[1]).toMatchObject({ method: 'GET', redirect: 'error' })
    const headers = new Headers(call?.[1]?.headers)
    expect(headers.get('authorization')).toBe('Bearer access-1')
    expect(headers.get('chatgpt-account-id')).toBe('account-1')

    response.resolve(usageResponse())
    await expect(Promise.all([first, second])).resolves.toEqual([true, true])
    await expect(readiness.check(signal)).resolves.toBe(true)
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('detects sign-out and replacement access tokens on disk even for the same account', async () => {
    const writer = new OpenAICodexCredentialStore(join(directory, 'auth.json'))
    await signIn(writer)
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(usageResponse())
      .mockResolvedValueOnce(usageResponse(401))
    const readiness = new WebRunReadiness(credentials, fetch)
    const signal = new AbortController().signal

    await expect(readiness.check(signal)).resolves.toBe(true)
    await writer.delete(OPENAI_CODEX_PROVIDER)
    await expect(readiness.check(signal)).resolves.toBe(false)
    expect(fetch).toHaveBeenCalledOnce()

    await signIn(writer, 'access-2')
    await expect(readiness.check(signal)).resolves.toBe(false)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(new Headers(fetch.mock.calls[1]?.[1]?.headers).get('authorization')).toBe('Bearer access-2')
  })

  it('ignores a late successful response from an invalidated account check', async () => {
    await signIn()
    const old = Promise.withResolvers<Response>()
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce(usageResponse(403))
    const readiness = new WebRunReadiness(credentials, fetch)
    const signal = new AbortController().signal

    const pending = readiness.check(signal)
    await vi.waitFor(() => { expect(fetch).toHaveBeenCalledOnce() })
    readiness.reset()
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    await expect(readiness.check(signal)).resolves.toBe(false)
    old.resolve(usageResponse())
    await expect(pending).resolves.toBe(false)
    await expect(readiness.check(signal)).resolves.toBe(false)
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('lets a cancelled caller leave a shared account probe running', async () => {
    await signIn()
    const response = Promise.withResolvers<Response>()
    const fetch = vi.fn<typeof globalThis.fetch>().mockReturnValueOnce(response.promise)
    const readiness = new WebRunReadiness(credentials, fetch)
    const cancelled = new AbortController()

    const first = readiness.check(cancelled.signal)
    await vi.waitFor(() => { expect(fetch).toHaveBeenCalledOnce() })
    const reason = new Error('cancelled model step')
    cancelled.abort(reason)
    await expect(first).rejects.toBe(reason)
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(false)

    const next = readiness.check(new AbortController().signal)
    response.resolve(usageResponse())
    await expect(next).resolves.toBe(true)
    expect(fetch).toHaveBeenCalledOnce()
  })
})
