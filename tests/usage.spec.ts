import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OAuthCredential } from '@earendil-works/pi-ai'
import { OpenAICodexWebAuth } from '../src/auth-routes.ts'
import {
  OPENAI_CODEX_USAGE_URL,
  isOpenAICodexReauthRequiredError,
  OpenAICodexReauthRequiredError,
  parseOpenAICodexResponseRateLimits,
  parseOpenAICodexUsage,
  parseOpenAICodexWebSocketRateLimits,
  readOpenAICodexRateLimits,
} from '../src/usage.ts'
import { OpenAICodexCredentialStore, OPENAI_CODEX_PROVIDER } from '../src/store.ts'
import { OpenAICodexService } from '../src/service.ts'

let root: string | undefined

afterEach(async () => {
  vi.unstubAllGlobals()
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

function response(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function payload(): unknown {
  return {
    plan_type: 'business',
    rate_limit: {
      allowed: true,
      limit_reached: false,
      primary_window: { used_percent: 13, limit_window_seconds: 604_800 },
      secondary_window: { used_percent: 40.5, limit_window_seconds: 18_000 },
    },
    credits: { has_credits: true, unlimited: false, balance: '42.5' },
    spend_control: {
      reached: false,
      individual_limit: {
        limit: '100',
        used: '25',
        remaining: '75',
        remaining_percent: 75,
      },
    },
    additional_rate_limits: [{
      metered_feature: 'codex_spark',
      limit_name: 'Codex Spark',
      rate_limit: {
        allowed: true,
        limit_reached: false,
        primary_window: { used_percent: 0, limit_window_seconds: 604_800 },
      },
    }],
  }
}

async function authenticatedStore(): Promise<OpenAICodexCredentialStore> {
  root = await mkdtemp(join(await realpath(tmpdir()), 'dsh-openai-codex-usage-'))
  const store = new OpenAICodexCredentialStore(join(root, 'auth.json'))
  const credential: OAuthCredential = {
    type: 'oauth',
    access: 'access-secret',
    refresh: 'refresh-secret',
    expires: Date.now() + 3_600_000,
    accountId: 'account-1',
  }
  await store.modify(OPENAI_CODEX_PROVIDER, () => Promise.resolve(credential))
  return store
}

function usageService(credentials: OpenAICodexCredentialStore, onAccountChanged?: () => void): OpenAICodexService {
  return new OpenAICodexService({
    credentials,
    ...onAccountChanged === undefined ? {} : { onAccountChanged },
    modifyReadImage: true,
    shareImagegenWithOtherModels: true,
    imageGenerationModel: 'gpt-image-2',
    reasoningSummary: 'auto',
    useWebSocketContextReuse: false,
    useNativeCompaction: false,
    contextWindow: null,
    fastModeDefault: false,
    automaticModelFallback: false,
    proxyMode: 'off',
    proxyUrl: '',
    modelCatalog: [],
  })
}

function liveHeaders(usedPercent: number): Headers {
  return new Headers({
    'x-codex-primary-used-percent': String(usedPercent),
    'x-codex-primary-window-minutes': '10080',
    'x-codex-primary-reset-at': '1735689600',
  })
}

describe('OpenAI Codex in-band quota', () => {
  it('parses independent valid buckets and ignores bad and unrelated headers', () => {
    const headers = liveHeaders(7.5)
    headers.set('x-codex-spark-secondary-used-percent', '0')
    headers.set('x-codex-spark-secondary-window-minutes', '300')
    headers.set('x-codex-spark-limit-name', 'Codex Spark')
    headers.set('x-codex-secondary-used-percent', '102')
    headers.set('x-codex-secondary-window-minutes', '300')
    headers.set('x-ratelimit-remaining-requests', '50')
    expect(parseOpenAICodexResponseRateLimits(headers)).toEqual([
      { id: 'codex', windows: [{ remainingPercent: 92.5, windowSeconds: 604800, resetAt: 1735689600 }] },
      { id: 'codex_spark', name: 'Codex Spark', windows: [{ remainingPercent: 100, windowSeconds: 18000 }] },
    ])
  })

  it('handles named WebSocket rate limit frames and ignores non-rate-limit frames', () => {
    expect(parseOpenAICodexWebSocketRateLimits({ type: 'response.completed' })).toEqual([])
    expect(parseOpenAICodexWebSocketRateLimits({
      type: 'codex.rate_limits',
      metered_limit_name: ' Codex-Spark ',
      rate_limits: {
        primary: { used_percent: 28, window_minutes: 10080, reset_at: 1735689600 },
        secondary: { used_percent: 99, window_minutes: -1 },
      },
    })).toEqual([{ id: 'codex_spark', windows: [{ remainingPercent: 72, windowSeconds: 604800, resetAt: 1735689600 }] }])
  })

  it('retains live updates from both transports that arrive during a quota read', async () => {
    let completeRead: ((value: Response) => void) | undefined
    const fetchMock = vi.fn(() => new Promise<Response>(resolve => { completeRead = resolve }))
    vi.stubGlobal('fetch', fetchMock)
    const service = usageService(await authenticatedStore())
    const listener = vi.fn()
    const unsubscribe = service.watchUsage(listener)
    try {
      const pending = service.usage()
      await vi.waitFor(() => { expect(fetchMock).toHaveBeenCalledOnce() })
      await service.observeResponseHeaders(liveHeaders(65), 'account-1')
      await service.observeWebSocketEvent({
        type: 'codex.rate_limits',
        rate_limits: { primary: { used_percent: 66, window_minutes: 10080 } },
      }, 'account-1')
      expect(listener).toHaveBeenCalledTimes(2)
      expect((await service.usage()).rateLimits[0]?.windows[0]?.remainingPercent).toBe(34)
      completeRead?.(response(payload()))
      const merged = await pending
      expect(merged.rateLimits[0]?.windows).toEqual([
        { remainingPercent: 34, windowSeconds: 604800 },
        { remainingPercent: 59.5, windowSeconds: 18000 },
      ])
      expect(merged.credits?.balance).toBe('42.5')
      expect(merged.individualLimit?.remaining).toBe('75')
      expect(service.usageSnapshot()).toEqual(merged)
      expect(fetchMock).toHaveBeenCalledOnce()
    } finally {
      unsubscribe()
      await service.dispose()
    }
  })

  it('clears account snapshots and ignores observations from former accounts', async () => {
    const store = await authenticatedStore()
    const accountChanged = vi.fn()
    const service = usageService(store, accountChanged)
    const listener = vi.fn()
    const unsubscribe = service.watchUsage(listener)
    try {
      await service.observeResponseHeaders(liveHeaders(45), 'account-1')
      expect(service.usageSnapshot()?.rateLimits[0]?.windows[0]?.remainingPercent).toBe(55)
      await store.modify(OPENAI_CODEX_PROVIDER, current => Promise.resolve({ ...current as OAuthCredential, accountId: 'account-2' }))
      service.accountChanged()
      expect(accountChanged).toHaveBeenCalledOnce()
      expect(service.usageSnapshot()).toBeUndefined()
      await service.observeResponseHeaders(liveHeaders(49), 'account-1')
      expect(service.usageSnapshot()).toBeUndefined()
      expect(listener).toHaveBeenCalledTimes(2)
      await service.observeResponseHeaders(liveHeaders(99), 'account-2')
      expect(service.usageSnapshot()?.rateLimits[0]?.windows[0]?.remainingPercent).toBe(1)
    } finally {
      unsubscribe()
      await service.dispose()
    }
  })
})

describe('OpenAI Codex usage', () => {
  it('projects rolling percentages and exact provider-supported balances', () => {
    expect(parseOpenAICodexUsage(payload())).toEqual({
      rateLimits: [
        {
          id: 'codex',
          name: 'Codex',
          windows: [
            { remainingPercent: 87, windowSeconds: 604_800 },
            { remainingPercent: 59.5, windowSeconds: 18_000 },
          ],
        },
        {
          id: 'codex_spark',
          name: 'Codex Spark',
          windows: [{ remainingPercent: 100, windowSeconds: 604_800 }],
        },
      ],
      credits: { unlimited: false, balance: '42.5' },
      individualLimit: {
        limit: '100',
        used: '25',
        remaining: '75',
        remainingPercent: 75,
      },
    })
  })

  it('projects the official backend model fallback instructions without exposing banner copy', () => {
    expect(parseOpenAICodexUsage({
      rate_limit: {
        primary_window: { used_percent: 100, limit_window_seconds: 18_000 },
      },
      rate_limit_upsell: {
        banner_type: 'model_recovery',
        blocked_model_slug: 'gpt-5.6-sol',
        fallback_model_slugs: ['gpt-5.6-luna', 'gpt-5.6-terra'],
        title: 'server-owned copy',
      },
    }).rateLimitUpsell).toEqual({
      kind: 'model-recovery',
      blockedModelSlug: 'gpt-5.6-sol',
      fallbackModelSlugs: ['gpt-5.6-luna', 'gpt-5.6-terra'],
    })
  })

  it('recognizes Luna Reserve without inventing a fallback list', () => {
    expect(parseOpenAICodexUsage({
      rate_limit_upsell: {
        banner_type: 'luna_reserve',
        presentation: 'dismissible',
        title: 'server-owned copy',
      },
    }).rateLimitUpsell).toEqual({ kind: 'luna-reserve' })
  })

  it('ignores unsupported backend fallback shapes while retaining quota data', () => {
    const parsed = parseOpenAICodexUsage({
      rate_limit: {
        primary_window: { used_percent: 10, limit_window_seconds: 18_000 },
      },
      rate_limit_upsell: {
        banner_type: 'model_recovery',
        blocked_model_slug: 'gpt-5.6-sol',
        fallback_model_slugs: ['gpt-5.6-luna', 42],
      },
    })
    expect(parsed.rateLimits[0]?.windows[0]?.remainingPercent).toBe(90)
    expect(parsed.rateLimitUpsell).toBeUndefined()
  })

  it('rejects percentages that would make a quota bar misleading', () => {
    expect(() => parseOpenAICodexUsage({
      rate_limit: {
        primary_window: { used_percent: 101, limit_window_seconds: 18_000 },
      },
    })).toThrow(/invalid used percentage/)
  })

  it('projects a valid WHAM reset_at without deriving a client-side timestamp', () => {
    const parsed = parseOpenAICodexUsage({
      rate_limit: {
        primary_window: {
          used_percent: 13,
          limit_window_seconds: 604_800,
          reset_at: 1_735_689_600,
        },
        secondary_window: {
          used_percent: 40,
          limit_window_seconds: 18_000,
        },
      },
    })

    expect(parsed.rateLimits[0]?.windows).toEqual([
      { remainingPercent: 87, windowSeconds: 604_800, resetAt: 1_735_689_600 },
      { remainingPercent: 60, windowSeconds: 18_000 },
    ])
  })

  it('treats an explicit null reset_at as unavailable without dropping quota data', () => {
    expect(parseOpenAICodexUsage({
      rate_limit: {
        primary_window: {
          used_percent: 13,
          limit_window_seconds: 604_800,
          reset_at: null,
        },
      },
    }).rateLimits[0]?.windows[0]).toEqual({
      remainingPercent: 87,
      windowSeconds: 604_800,
    })
  })

  it.each(['1735689600', 0, -1, 1.5, Number.MAX_SAFE_INTEGER])(
    'fails closed when reset_at is present but invalid (%s)', resetAt => {
      expect(() => parseOpenAICodexUsage({
        rate_limit: {
          primary_window: {
            used_percent: 0,
            limit_window_seconds: 604_800,
            reset_at: resetAt,
          },
        },
      })).toThrow(/invalid rate-limit reset time/)
    },
  )

  it('reads the fixed usage endpoint with refreshed plugin credentials', async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => response(payload()))
    vi.stubGlobal('fetch', fetchMock)
    const usage = await readOpenAICodexRateLimits(await authenticatedStore())

    expect(usage.rateLimits[0]?.windows[0]?.remainingPercent).toBe(87)
    expect(fetchMock).toHaveBeenCalledOnce()
    const [url, init] = fetchMock.mock.calls[0] ?? []
    expect(url).toBe(OPENAI_CODEX_USAGE_URL)
    expect(init).toMatchObject({
      method: 'GET',
      redirect: 'error',
      headers: {
        authorization: 'Bearer access-secret',
        'chatgpt-account-id': 'account-1',
        'cache-control': 'no-store',
      },
    })
  })

  it('uses an injected request transport for the usage endpoint', async () => {
    const requestFetch = vi.fn(async () => response(payload()))
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('global fetch must not run') }))

    const usage = await readOpenAICodexRateLimits(
      await authenticatedStore(),
      requestFetch,
    )

    expect(usage.rateLimits[0]?.windows[0]?.remainingPercent).toBe(87)
    expect(requestFetch).toHaveBeenCalledOnce()
  })

  it.each([401, 403])('throws a secret-free reauthorization error for usage HTTP %s', async status => {
    vi.stubGlobal('fetch', vi.fn(async () => response({
      error: 'fixture-response-secret',
      token: 'fixture-response-token',
    }, status)))

    let caught: unknown
    try {
      await readOpenAICodexRateLimits(await authenticatedStore())
    } catch (error: unknown) {
      caught = error
    }

    expect(caught).toBeInstanceOf(OpenAICodexReauthRequiredError)
    expect(isOpenAICodexReauthRequiredError(caught)).toBe(true)
    expect(caught).toMatchObject({ code: 'OPENAI_CODEX_REAUTH_REQUIRED' })
    for (const secret of [
      'access-secret',
      'refresh-secret',
      'account-1',
      'fixture-response-secret',
      'fixture-response-token',
    ]) {
      expect(String(caught)).not.toContain(secret)
      expect(JSON.stringify(caught)).not.toContain(secret)
    }
  })

  it('keeps a signed-in account usable when quota metadata is unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response({ error: 'unavailable' }, 503)))
    const status = await new OpenAICodexWebAuth(await authenticatedStore()).status()

    expect(status).toEqual({
      status: 'signed-in',
      usage: { rateLimits: [] },
      quotaError: 'OpenAI Codex usage request failed with HTTP 503',
    })
    expect(status).not.toHaveProperty('expiresAt')
  })
})
