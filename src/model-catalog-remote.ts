import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { createModels } from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "./oauth-provider.ts";
import { OPENAI_CODEX_PROVIDER } from "./store.ts";
import type { OpenAICodexCredentialStore } from "./store.ts";

const CATALOG_URL = "https://chatgpt.com/backend-api/codex/models";
// Whole client version from the Codex reference tag rust-v0.174.0-alpha.14.
const CATALOG_CLIENT_VERSION = "0.174.0";
const CATALOG_TIMEOUT_MS = 15_000;
const CATALOG_MAX_BODY_BYTES = 4 * 1024 * 1024;

/** Use the plugin's OAuth credential and proxy transport for catalog discovery. */
export interface OpenAICodexRemoteCatalogOptions {
  readonly credentials: OpenAICodexCredentialStore;
  readonly fetch: typeof globalThis.fetch;
  readonly clientVersion?: string;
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

  async fetch(expected: CatalogIdentity, signal: AbortSignal): Promise<{
    readonly identity: CatalogIdentity;
    readonly document: unknown;
  }> {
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
    url.searchParams.set("client_version", this.options.clientVersion ?? CATALOG_CLIENT_VERSION);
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
