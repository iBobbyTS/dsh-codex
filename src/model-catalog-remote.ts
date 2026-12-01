import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { createModels } from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "./oauth-provider.ts";
import { OPENAI_CODEX_PROVIDER } from "./store.ts";
import type { OpenAICodexCredentialStore } from "./store.ts";

const CATALOG_URL = "https://chatgpt.com/backend-api/codex/models";
const LATEST_RELEASE_URL = "https://api.github.com/repos/openai/codex/releases/latest";
const RELEASE_TTL_MS = 60 * 60_000;
const CATALOG_TIMEOUT_MS = 15_000;
const CATALOG_MAX_BODY_BYTES = 4 * 1024 * 1024;

/** Use the plugin's OAuth credential and proxy transport for catalog discovery. */
export interface OpenAICodexRemoteCatalogOptions {
  readonly credentials: OpenAICodexCredentialStore;
  readonly fetch: typeof globalThis.fetch;
}

interface CatalogIdentity {
  readonly accountId: string;
  readonly key: string;
  readonly signature: string;
}

/** A rejected credential can no longer authorize account-specific metadata. */
export class OpenAICodexCatalogAuthorizationError extends Error {}

/** Fingerprint only file identity and metadata so synchronous reads never inspect tokens. */
export function catalogCredentialSignature(filename: string): string | undefined {
  try {
    const stat = statSync(filename, { bigint: true });
    if (stat.isFile()) return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch {
    // An unavailable credential file cannot authorize an online snapshot.
  }
  return undefined;
}

async function readCatalogBody(response: Response, signal: AbortSignal): Promise<unknown> {
  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error("OpenAI Codex catalog returned no response body");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const chunks: string[] = [];
  let length = 0;
  try {
    if (Number(response.headers.get("content-length")) > CATALOG_MAX_BODY_BYTES) {
      throw new Error("OpenAI Codex catalog exceeded the response size limit");
    }
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > CATALOG_MAX_BODY_BYTES) {
        throw new Error("OpenAI Codex catalog exceeded the response size limit");
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return JSON.parse(chunks.join(""));
  } catch (error: unknown) {
    void reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function catalogIdentityKey(accountId: string, access: string): string {
  return createHash("sha256").update(accountId).update("\0").update(access).digest("hex");
}

/** Fetch remote models without leaking credentials into the returned document or cache key. */
export class OpenAICodexRemoteCatalog {
  private readonly models: ReturnType<typeof createModels>;
  private release: { version: string; expiresAt: number } | undefined;

  constructor(private readonly options: OpenAICodexRemoteCatalogOptions) {
    this.models = createModels({ credentials: options.credentials });
    this.models.setProvider(openaiCodexProvider(options.fetch));
  }

  credentialSignature(): string | undefined {
    return catalogCredentialSignature(this.options.credentials.filename);
  }

  async identity(): Promise<CatalogIdentity | undefined> {
    const signature = this.credentialSignature();
    if (signature === undefined) return undefined;
    const credential = await this.options.credentials.read(OPENAI_CODEX_PROVIDER);
    if (credential?.type !== "oauth" || typeof credential.accountId !== "string"
      || credential.accountId.length === 0 || this.credentialSignature() !== signature) return undefined;
    return {
      accountId: credential.accountId,
      key: catalogIdentityKey(credential.accountId, credential.access),
      signature,
    };
  }

  private async clientVersion(signal: AbortSignal): Promise<string> {
    if (this.release && this.release.expiresAt > Date.now()) return this.release.version;
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
    try {
      const response = await this.options.fetch(LATEST_RELEASE_URL, {
        redirect: "error",
        signal: timeout,
        headers: { accept: "application/vnd.github+json", "user-agent": "dsh-openai-codex" },
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        throw new Error(`Codex release lookup failed (${response.status})`);
      }
      const release = await readCatalogBody(response, timeout) as { tag_name?: unknown } | null;
      const tag = release?.tag_name;
      const version = typeof tag === "string" ? /^rust-v(\d+\.\d+\.\d+)(?:-[a-z0-9.]+)?$/u.exec(tag)?.[1] : undefined;
      if (version === undefined) throw new Error("Unrecognized Codex release tag");
      timeout.throwIfAborted();
      this.release = { version, expiresAt: Date.now() + RELEASE_TTL_MS };
      return version;
    } catch (error) {
      signal.throwIfAborted();
      if (this.release) {
        this.release = { ...this.release, expiresAt: Date.now() + 60_000 };
        return this.release.version;
      }
      throw error;
    }
  }

  async fetch(expected: CatalogIdentity, signal: AbortSignal): Promise<{
    readonly identity: CatalogIdentity;
    readonly document: unknown;
  }> {
    const version = await this.clientVersion(signal);
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(CATALOG_TIMEOUT_MS)]);
    const auth = await this.models.getAuth(OPENAI_CODEX_PROVIDER, { signal: timeout });
    const access = auth?.auth.apiKey;
    const active = await this.identity();
    if (access === undefined || active === undefined || active.accountId !== expected.accountId
      || catalogIdentityKey(active.accountId, access) !== active.key) {
      throw new OpenAICodexCatalogAuthorizationError("OpenAI Codex catalog credential changed");
    }
    timeout.throwIfAborted();
    const url = new URL(CATALOG_URL);
    url.searchParams.set("client_version", version);
    const response = await this.options.fetch(url, {
      method: "GET",
      redirect: "error",
      signal: timeout,
      headers: {
        authorization: `Bearer ${access}`,
        "chatgpt-account-id": active.accountId,
        accept: "application/json",
        "cache-control": "no-store",
        "user-agent": "dsh-openai-codex",
      },
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      if (response.status === 401 || response.status === 403) {
        throw new OpenAICodexCatalogAuthorizationError("OpenAI Codex catalog authorization was rejected");
      }
      throw new Error(`OpenAI Codex catalog request failed (${response.status})`);
    }
    const document = await readCatalogBody(response, timeout);
    timeout.throwIfAborted();
    const identity = await this.identity();
    if (identity === undefined || identity.key !== active.key) {
      throw new OpenAICodexCatalogAuthorizationError("OpenAI Codex catalog credential changed");
    }
    return { identity, document };
  }
}
