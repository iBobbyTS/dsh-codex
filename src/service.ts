/** Shared host service consumed by optional OpenAI Codex front-door adapters. */

import type { AuthInteraction } from "@earendil-works/pi-ai";
import type { Context } from "@deepseek-ai/cordis";
import {
  loginOpenAICodex,
  logoutOpenAICodex,
  openAICodexAuthStatus,
} from "./auth.ts";
import type { OpenAICodexAuthStatus } from "./auth.ts";
import { OPENAI_CODEX_PROVIDER, OpenAICodexCredentialStore } from "./store.ts";
import { OpenAICodexProxyTransport } from "./proxy.ts";
import type { ProxyPreferences } from "./proxy.ts";
import { ImageToolPolicy } from "./tool-policy.ts";
import type {
  ContextWindowPreferences,
  FastModePreferences,
  ImageToolPreferences,
  ModelCatalogEntry,
  ModelCatalogSettings,
  ModelFallbackPreferences,
  ResponseApiPreferences,
  SearchPreferences,
} from "./tool-policy.ts";
import {
  isOpenAICodexReauthRequiredError,
  normalizeOpenAICodexLimitId,
  parseOpenAICodexResponseRateLimits,
  parseOpenAICodexWebSocketRateLimits,
  readOpenAICodexRateLimits,
} from "./usage.ts";
import type { OpenAICodexRateLimit, OpenAICodexRateLimitWindow, OpenAICodexUsage } from "./usage.ts";

const USAGE_CACHE_MS = 15_000;
const USAGE_BACKGROUND_REFRESH_MS = 60_000;

interface ObservedWindow {
  id: string;
  name?: string;
  window: OpenAICodexRateLimitWindow;
  revision: number;
  receivedAt: number;
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    /** Provider-owned account and preference service for optional front doors. */
    openAICodex: OpenAICodexService;
  }
}

/** Initial settings contributed by the bundle configuration. */
export interface OpenAICodexServiceOptions
  extends
    ImageToolPreferences,
    ResponseApiPreferences,
    ContextWindowPreferences,
    FastModePreferences,
    ModelFallbackPreferences,
    ProxyPreferences {
  credentialFile?: string;
  credentials?: OpenAICodexCredentialStore;
  onAccountChanged?: () => void;
  settingsNamespace?: string;
  models?: string[] | undefined;
  modelContextWindows?: Record<string, number | null> | undefined;
  useCodexSearch?: boolean;
  modelCatalog: readonly ModelCatalogEntry[] | (() => readonly ModelCatalogEntry[]);
}

/**
 * One provider-owned host service shared by Web routes and terminal adapters.
 * Credentials and live policy stay singletons even when several front doors are mounted.
 */
export class OpenAICodexService {
  readonly settingsNamespace: string;
  readonly credentials: OpenAICodexCredentialStore;
  readonly policy: ImageToolPolicy;
  readonly proxy: OpenAICodexProxyTransport;
  private readonly stopProxyWatch: () => void;
  private readonly onAccountChanged: (() => void) | undefined;
  private readonly usageWatchers = new Set<() => void>();
  private readonly observedWindows = new Map<string, ObservedWindow>();
  private usageCache:
    | { expiresAt: number; request: Promise<OpenAICodexUsage> }
    | undefined;
  private usageAccount: string | undefined;
  private usageGeneration = 0;
  private observationRevision = 0;
  private liveUsageExpiresAt = 0;
  private usageReadStartedAt = 0;
  private fullUsage: OpenAICodexUsage | undefined;
  private lastUsage: OpenAICodexUsage | undefined;

  constructor(options: OpenAICodexServiceOptions) {
    this.settingsNamespace = options.settingsNamespace ?? "llm-openai-codex";
    this.credentials = options.credentials ?? new OpenAICodexCredentialStore(options.credentialFile);
    this.onAccountChanged = options.onAccountChanged;
    // Only preferences belong in the settings composition base: `modelCatalog`
    // is a live thunk and `credentialFile` is not a preference, and either one
    // reaching the descriptor makes settings.describe() fail to materialize.
    const {
      modelCatalog,
      models,
      credentials: _credentials,
      onAccountChanged: _onAccountChanged,
      credentialFile: _credentialFile,
      settingsNamespace: _settingsNamespace,
      ...preferences
    } = options;
    this.policy = new ImageToolPolicy({ ...preferences, ...models === undefined ? {} : { models } }, modelCatalog);
    this.proxy = new OpenAICodexProxyTransport(() =>
      this.policy.proxySnapshot()
    );
    void this.proxy.apply().catch((error: unknown) => {
      process.stderr.write(
        `[dsh-codex] failed to apply proxy settings: ${error instanceof Error ? error.message : String(error)}\n`
      );
    });
    this.stopProxyWatch = this.policy.watchProxyPreferences(() => {
      void this.proxy.apply().catch((error: unknown) => {
        process.stderr.write(
          `[dsh-codex] failed to apply proxy settings: ${error instanceof Error ? error.message : String(error)}\n`
        );
      });
    });
  }

  /** Bind browser writes to the owning plugin entry in the active profile. */
  attachSettings(ctx: Context, namespace: string, owner: Context["fiber"]): void {
    this.policy.attach(ctx, namespace, owner);
  }

  /** Accept values committed in place by Harness's volatile configuration path. */
  refreshSettings(options: Partial<OpenAICodexServiceOptions>): void {
    const { modelCatalog: _catalog, credentials: _credentials, credentialFile: _file,
      onAccountChanged: _onAccountChanged, settingsNamespace: _namespace, ...preferences } = options;
    this.policy.refresh(preferences);
  }

  /** Start the provider-native OAuth lifecycle. */
  async login(interaction: AuthInteraction): Promise<void> {
    await this.proxy.apply();
    await loginOpenAICodex(interaction, this.credentials, this.proxy.fetch);
    this.accountChanged();
  }

  /** Clear the selected credential; explicit shared files affect their other consumers too. */
  async logout(): Promise<void> {
    await logoutOpenAICodex(this.credentials);
    this.accountChanged();
  }

  /** Invalidate account-bound state after a front door writes or clears credentials. */
  accountChanged(): void {
    this.clearUsage();
    this.onAccountChanged?.();
  }

  private clearUsage(accountId?: string): void {
    this.usageGeneration++;
    this.usageAccount = accountId;
    this.usageCache = undefined;
    this.fullUsage = undefined;
    this.lastUsage = undefined;
    this.liveUsageExpiresAt = 0;
    this.usageReadStartedAt = 0;
    this.observedWindows.clear();
    this.notifyUsage();
  }

  /** Read non-secret authentication metadata. */
  authStatus(): Promise<OpenAICodexAuthStatus> {
    return openAICodexAuthStatus(this.credentials);
  }

  /** Read current subscription limits without issuing a model request. */
  async usage(forceRefresh = false): Promise<OpenAICodexUsage> {
    const startedGeneration = this.usageGeneration;
    const accountId = await this.storedAccountId();
    if (startedGeneration !== this.usageGeneration) throw new Error('OpenAI Codex account changed while loading usage');
    this.syncUsageAccount(accountId);
    if (accountId === undefined) throw new Error('OpenAI Codex is signed out');
    const now = Date.now();
    const live = !forceRefresh && this.liveUsageExpiresAt > now ? this.lastUsage : undefined;
    if (!forceRefresh && this.usageCache !== undefined && this.usageCache.expiresAt > now) {
      return live ?? await this.usageCache.request;
    }
    if (live !== undefined && this.usageReadStartedAt + USAGE_BACKGROUND_REFRESH_MS > now) return live;
    const generation = this.usageGeneration;
    const revision = this.observationRevision;
    this.usageReadStartedAt = now;
    const request: Promise<OpenAICodexUsage> = readOpenAICodexRateLimits(this.credentials, this.proxy.fetch, accountId)
      .then(async usage => {
        if (generation !== this.usageGeneration || await this.storedAccountId() !== accountId
          || generation !== this.usageGeneration) {
          throw new Error('OpenAI Codex account changed while loading usage');
        }
        const latest = this.usageCache;
        if (latest?.request !== request) return await latest?.request ?? this.lastUsage ?? usage;
        this.fullUsage = usage;
        for (const [key, entry] of this.observedWindows) {
          if (entry.revision <= revision && (live === undefined || entry.receivedAt + USAGE_CACHE_MS <= now)) {
            this.observedWindows.delete(key);
          }
        }
        const previous = this.lastUsage;
        this.lastUsage = this.mergedUsage();
        if (this.observedWindows.size > 0 && JSON.stringify(previous) !== JSON.stringify(this.lastUsage)) this.notifyUsage();
        return this.lastUsage;
      })
      .catch((error: unknown) => {
        if (this.usageCache?.request === request) {
          this.usageCache = undefined;
          if (isOpenAICodexReauthRequiredError(error) && this.lastUsage !== undefined) this.clearUsage(accountId);
          else if (forceRefresh) {
            // Keep valid live windows if a separate account read is temporarily unavailable.
            this.fullUsage = undefined;
            this.lastUsage = this.observedWindows.size === 0 ? undefined : this.mergedUsage();
          }
        }
        throw error;
      });
    this.usageCache = { expiresAt: now + USAGE_CACHE_MS, request };
    if (live !== undefined) {
      // Preserve regular account refreshes even while API streams keep quota windows fresh.
      void request.catch(() => undefined);
      return live;
    }
    return await request;
  }

  /** Subscribe to changes from in-band usage data or a changed account. */
  watchUsage(listener: () => void): () => void {
    this.usageWatchers.add(listener);
    return () => { this.usageWatchers.delete(listener); };
  }

  private notifyUsage(): void {
    for (const listener of this.usageWatchers) {
      try { listener(); } catch { /* A disconnected consumer cannot interrupt model streaming. */ }
    }
  }

  /** Accept rate-limit windows returned in first-party Responses HTTP headers. */
  observeResponseHeaders(headers: Headers, accountId: string): Promise<void> {
    return this.observeUsage(parseOpenAICodexResponseRateLimits(headers), accountId);
  }

  /** Accept rate-limit windows in a first-party Responses WebSocket control frame. */
  observeWebSocketEvent(event: unknown, accountId: string): Promise<void> {
    return this.observeUsage(parseOpenAICodexWebSocketRateLimits(event), accountId);
  }

  private async storedAccountId(): Promise<string | undefined> {
    const credential = await this.credentials.read(OPENAI_CODEX_PROVIDER);
    const id = credential?.type === 'oauth' ? credential.accountId : undefined;
    return typeof id === 'string' && id.length > 0 ? id : undefined;
  }

  private syncUsageAccount(accountId: string | undefined): void {
    if (this.usageAccount !== undefined && this.usageAccount !== accountId) this.clearUsage(accountId);
    else this.usageAccount = accountId;
  }

  private async observeUsage(buckets: readonly OpenAICodexRateLimit[], accountId: string): Promise<void> {
    if (buckets.length === 0 || accountId.length === 0) return;
    const generation = this.usageGeneration;
    const revision = ++this.observationRevision;
    const current = await this.storedAccountId().catch(() => null);
    if (current === null || generation !== this.usageGeneration) return;
    this.syncUsageAccount(current);
    if (current !== accountId) return;
    const receivedAt = Date.now();
    let applied = false;
    for (const bucket of buckets) {
      for (const window of bucket.windows) {
        const key = `${bucket.id}/${String(window.windowSeconds)}`;
        const previous = this.observedWindows.get(key);
        if (previous !== undefined && previous.revision >= revision) continue;
        const name = bucket.name ?? previous?.name;
        this.observedWindows.set(key, { id: bucket.id, ...name === undefined ? {} : { name }, window, revision, receivedAt });
        applied = true;
      }
    }
    if (!applied) return;
    const updated = this.mergedUsage();
    const changed = JSON.stringify(updated.rateLimits) !== JSON.stringify(this.lastUsage?.rateLimits);
    this.lastUsage = updated;
    this.liveUsageExpiresAt = receivedAt + USAGE_CACHE_MS;
    if (changed) this.notifyUsage();
  }

  private mergedUsage(): OpenAICodexUsage {
    const limits = new Map(this.fullUsage?.rateLimits.map(bucket => [normalizeOpenAICodexLimitId(bucket.id), bucket]));
    for (const { id, name, window } of this.observedWindows.values()) {
      const bucket = limits.get(id);
      const windows = [...bucket?.windows ?? []];
      const existingIndex = windows.findIndex(w => w.windowSeconds === window.windowSeconds);
      const prior = windows[existingIndex];
      const patched = window.resetAt === undefined && prior?.resetAt !== undefined
        ? { ...window, resetAt: prior.resetAt } : window;
      if (existingIndex < 0) windows.push(patched);
      else windows[existingIndex] = patched;
      const displayName = name ?? bucket?.name ?? (id === 'codex' ? 'Codex' : undefined);
      limits.set(id, { id: bucket?.id ?? id, ...displayName === undefined ? {} : { name: displayName }, windows });
    }
    return { ...this.fullUsage, rateLimits: [...limits.values()] };
  }

  /** Last successful account snapshot, used without delaying a healthy model request. */
  usageSnapshot(): OpenAICodexUsage | undefined {
    return this.lastUsage;
  }

  imagePreferences(): ImageToolPreferences {
    return this.policy.snapshot();
  }

  updateImagePreferences(
    patch: Partial<ImageToolPreferences>
  ): Promise<ImageToolPreferences> {
    return this.policy.update(patch);
  }

  searchPreferences(): SearchPreferences {
    return this.policy.searchSnapshot();
  }

  responsePreferences(): ResponseApiPreferences {
    return this.policy.responseApiSnapshot();
  }

  updateResponsePreferences(
    patch: Partial<ResponseApiPreferences>
  ): Promise<ResponseApiPreferences> {
    return this.policy.updateResponseApi(patch);
  }

  contextWindowPreferences(): ContextWindowPreferences {
    return this.policy.contextWindowSnapshot();
  }

  updateContextWindowPreferences(
    patch: Partial<ContextWindowPreferences>
  ): Promise<ContextWindowPreferences> {
    return this.policy.updateContextWindow(patch);
  }

  fastModePreferences(): FastModePreferences {
    return this.policy.fastModeSnapshot();
  }

  updateFastModePreferences(
    patch: Partial<FastModePreferences>
  ): Promise<FastModePreferences> {
    return this.policy.updateFastMode(patch);
  }

  modelFallbackPreferences(): ModelFallbackPreferences {
    return this.policy.modelFallbackSnapshot();
  }

  updateModelFallbackPreferences(
    patch: Partial<ModelFallbackPreferences>
  ): Promise<ModelFallbackPreferences> {
    return this.policy.updateModelFallback(patch);
  }

  modelCatalogSettings(): ModelCatalogSettings {
    return this.policy.modelCatalogSnapshot();
  }

  proxyPreferences(): ProxyPreferences {
    return this.policy.proxySnapshot();
  }

  async updateProxyPreferences(
    patch: Partial<ProxyPreferences>
  ): Promise<ProxyPreferences> {
    const preferences = await this.policy.updateProxy(patch);
    await this.proxy.apply();
    return preferences;
  }

  async dispose(): Promise<void> {
    this.stopProxyWatch();
    this.usageWatchers.clear();
    this.clearUsage();
    await this.proxy.dispose();
  }
}
