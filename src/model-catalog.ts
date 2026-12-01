import type { Api, Model, ThinkingLevelMap } from "@earendil-works/pi-ai";
import { OpenAICodexCatalogAuthorizationError, OpenAICodexRemoteCatalog } from "./model-catalog-remote.ts";
import type { OpenAICodexRemoteCatalogOptions } from "./model-catalog-remote.ts";

import { OPENAI_CODEX_PROVIDER } from "./store.ts";

const EMPTY_MODELS: readonly OpenAICodexModel[] = [];
const REMOTE_CATALOG_TTL_MS = 5 * 60_000;
const REMOTE_CATALOG_RETRY_MS = 60_000;

/** Model-specific capabilities advertised by the Codex catalog. */
export interface OpenAICodexModelCapabilities {
  readonly useResponsesLite: boolean;
  readonly supportsReasoningEffortUpdates: boolean;
  readonly supportsReasoningSummary?: boolean;
  readonly serviceTiers?: readonly string[];
}

/** pi-ai model carrying optional, provider-owned metadata. */
export type OpenAICodexModel = Model<Api> & { readonly codex?: OpenAICodexModelCapabilities };

const DEFAULT_CAPABILITIES: OpenAICodexModelCapabilities = Object.freeze({
  useResponsesLite: false,
  supportsReasoningEffortUpdates: false,
});

/** Read capability flags without inferring support from the model's name. */
export function getOpenAICodexModelCapabilities(model: Model<Api> | undefined): OpenAICodexModelCapabilities {
  return (model as OpenAICodexModel | undefined)?.codex ?? DEFAULT_CAPABILITIES;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

const slugOrder = new Intl.Collator("en", { numeric: true });
const numericVersion = /^\d+(?:\.\d+)*$/u;

function descendingSlug(left: OpenAICodexModel, right: OpenAICodexModel): number {
  return slugOrder.compare(right.id, left.id);
}

function orderModels(models: readonly OpenAICodexModel[]): OpenAICodexModel[] {
  const newest = new Map<string, { model: OpenAICodexModel; version: string }>();
  const daybreak: OpenAICodexModel[] = [];
  for (const model of models) {
    if (model.id.includes("daybreak")) {
      daybreak.push(model);
      continue;
    }
    const segments = model.id.split("-");
    const version = segments[1];
    const family = segments.at(-1);
    if (segments.length < 3 || !version || !family || !numericVersion.test(version)) continue;
    const previous = newest.get(family);
    const comparison = previous === undefined ? 1 : slugOrder.compare(version, previous.version);
    if (previous === undefined || comparison > 0 || (comparison === 0 && descendingSlug(model, previous.model) < 0)) {
      newest.set(family, { model, version });
    }
  }
  const featured = [...newest.values()].sort((left, right) =>
    slugOrder.compare(right.version, left.version) || slugOrder.compare(left.model.id, right.model.id)
  ).map(entry => entry.model);
  const leading = new Set([...featured, ...daybreak]);
  const remaining = models.filter(model => !leading.has(model)).sort(descendingSlug);
  return [...featured, ...daybreak.sort(descendingSlug), ...remaining];
}

function displayName(id: string, provided: unknown): string {
  if (/^(?:daybreak-.+|gpt-\d+(?:\.\d+)*-[a-z]+)$/u.test(id)) {
    return id.split("-").map(word => word === "gpt" ? "GPT" : word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
  }
  return typeof provided === "string" && provided.trim() ? provided : id;
}

function defaultWindow(id: string): number {
  if (id.includes("daybreak") || /-(?:astra|sol)$/u.test(id)) return 1_000_000;
  if (id.includes("terra")) return 500_000;
  if (id.includes("luna")) return 300_000;
  return 1_000_000;
}

/** Read picker-visible chat models from the authenticated Codex catalog. */
export function parseOpenAICodexModels(document: unknown): readonly OpenAICodexModel[] {
  const entries = record(document)?.["models"];
  if (!Array.isArray(entries)) throw new Error("Invalid Codex model catalog");
  const discovered = new Map<string, OpenAICodexModel>();
  for (const value of entries) {
    const entry = record(value);
    const id = entry?.["slug"];
    if (!entry || entry["visibility"] !== "list" ||
      typeof id !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id) ||
      discovered.has(id)) continue;
    const modalities = entry["input_modalities"];
    const input: ("text" | "image")[] = Array.isArray(modalities)
      ? modalities.filter((item): item is "text" | "image" => item === "text" || item === "image")
      : ["text", "image"];
    if (!input.includes("text")) continue;
    const levels = entry["supported_reasoning_levels"];
    const efforts = Array.isArray(levels)
      ? levels.flatMap(level => {
        const effort = record(level)?.["effort"];
        return typeof effort === "string" ? [effort] : [];
      }) : undefined;
    const thinkingLevelMap: ThinkingLevelMap = {};
    if (efforts !== undefined) {
      for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const) {
        thinkingLevelMap[level] = efforts.includes(level) ? level : null;
      }
      if (!efforts.includes("minimal") && efforts.includes("low")) thinkingLevelMap.minimal = "low";
    }
    const contextWindow = defaultWindow(id);
    const maxOutputTokens = entry["max_output_tokens"];
    const advertisedTiers = entry["service_tiers"];
    const serviceTiers = Array.isArray(advertisedTiers) ? advertisedTiers.flatMap(tier => {
      const id = record(tier)?.["id"];
      return typeof id === "string" && /^[a-z][a-z0-9_-]*$/u.test(id) ? [id] : [];
    }) : [];
    discovered.set(id, {
      id,
      api: "openai-codex-responses",
      provider: OPENAI_CODEX_PROVIDER,
      baseUrl: "https://chatgpt.com/backend-api",
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      name: displayName(id, entry["display_name"]),
      contextWindow,
      maxTokens: Math.min(positiveInteger(maxOutputTokens) ? maxOutputTokens : 128_000, contextWindow),
      input,
      reasoning: efforts === undefined || efforts.length > 0,
      ...(efforts === undefined ? {} : { thinkingLevelMap }),
      codex: Object.freeze({
        useResponsesLite: entry["use_responses_lite"] === true,
        supportsReasoningEffortUpdates: entry["supports_reasoning_effort_updates"] === true,
        ...(typeof entry["supports_reasoning_summary_parameter"] === "boolean"
          ? { supportsReasoningSummary: entry["supports_reasoning_summary_parameter"] } : {}),
        serviceTiers: Object.freeze(serviceTiers),
      }),
    });
  }
  return orderModels([...discovered.values()]);
}

/** Cache the last authenticated remote catalog for the current credential. */
export class OpenAICodexModelCatalog {
  private readonly remote: OpenAICodexRemoteCatalog | undefined;
  private remoteSnapshot: {
    readonly key: string;
    readonly credentialSignature: string;
    readonly models: readonly OpenAICodexModel[];
  } | undefined;
  private nextAttempt: { readonly key: string; readonly after: number } | undefined;
  private modelsEtag: string | undefined;
  private pending: {
    readonly controller: AbortController;
    readonly result: Promise<readonly OpenAICodexModel[]>;
  } | undefined;

  constructor(remote?: OpenAICodexRemoteCatalogOptions) {
    this.remote = remote === undefined ? undefined : new OpenAICodexRemoteCatalog(remote);
  }

  /** Read today's best catalog without waiting for network I/O. */
  getModels(): readonly OpenAICodexModel[] {
    const snapshot = this.remoteSnapshot;
    if (snapshot !== undefined && this.remote?.credentialSignature() === snapshot.credentialSignature) {
      return snapshot.models;
    }
    return EMPTY_MODELS;
  }

  /** Invalidate in-memory official metadata on sign-in, sign-out, or service disposal. */
  invalidateRemote(): void {
    this.pending?.controller.abort();
    this.pending = undefined;
    this.remoteSnapshot = undefined;
    this.nextAttempt = undefined;
    this.modelsEtag = undefined;
  }

  /** Refresh authenticated model discovery, reusing one in-flight request and the last valid snapshot. */
  refresh(etag?: string): Promise<readonly OpenAICodexModel[]> {
    if (this.remote === undefined) return Promise.resolve(this.getModels());
    if (etag !== undefined && etag !== this.modelsEtag) {
      this.modelsEtag = etag;
      this.nextAttempt = undefined;
    }
    if (this.pending !== undefined) return this.pending.result;
    const controller = new AbortController();
    const result = this.refreshRemote(this.remote, controller.signal).finally(() => {
      if (this.pending?.controller === controller) this.pending = undefined;
    });
    this.pending = { controller, result };
    return result;
  }

  private async refreshRemote(remote: OpenAICodexRemoteCatalog, signal: AbortSignal): Promise<readonly OpenAICodexModel[]> {
    let refreshKey: string | undefined;
    try {
      const identity = await remote.identity();
      if (signal.aborted) return this.getModels();
      if (identity === undefined) {
        this.remoteSnapshot = undefined;
        this.nextAttempt = undefined;
      } else {
        refreshKey = identity.key;
        if (this.remoteSnapshot?.key !== identity.key) this.remoteSnapshot = undefined;
        else this.remoteSnapshot = { ...this.remoteSnapshot, credentialSignature: identity.signature };
        if (this.nextAttempt?.key === identity.key && this.nextAttempt.after > Date.now()) return this.getModels();

        const fetched = await remote.fetch(identity, signal);
        if (signal.aborted) return this.getModels();
        if (this.remoteSnapshot?.key !== fetched.identity.key) this.remoteSnapshot = undefined;
        refreshKey = fetched.identity.key;
        const models = parseOpenAICodexModels(fetched.document);

        this.remoteSnapshot = { key: refreshKey, credentialSignature: fetched.identity.signature, models };
        this.nextAttempt = { key: refreshKey, after: Date.now() + REMOTE_CATALOG_TTL_MS };
      }
    } catch (error: unknown) {
      if (!signal.aborted) {
        if (refreshKey === undefined || error instanceof OpenAICodexCatalogAuthorizationError) this.remoteSnapshot = undefined;
        this.nextAttempt = refreshKey === undefined ? undefined : { key: refreshKey, after: Date.now() + REMOTE_CATALOG_RETRY_MS };
      }
    }
    return this.getModels();
  }
}
