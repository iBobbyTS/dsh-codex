import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getOpenAICodexModelCapabilities, OpenAICodexModelCatalog } from "../src/model-catalog.ts";
import { OPENAI_CODEX_PROVIDER, OpenAICodexCredentialStore } from "../src/store.ts";

const bundled: readonly Model<Api>[] = [{
  id: "gpt-5.6-sol",
  name: "Bundled",
  api: "openai-codex-responses",
  provider: OPENAI_CODEX_PROVIDER,
  baseUrl: "https://chatgpt.com/backend-api",
  reasoning: true,
  input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 272_000,
  maxTokens: 128_000,
}];

const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

function model(slug: string) {
  return {
    slug,
    visibility: "list",
    context_window: 272_000,
    use_responses_lite: true,
    supports_reasoning_effort_updates: true,
  };
}

async function fixture(fetch: typeof globalThis.fetch) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "dsh-codex-remote-catalog-"));
  directories.push(directory);
  const credentials = new OpenAICodexCredentialStore(join(directory, "auth.json"));
  const cacheFile = join(directory, "models_cache.json");
  await writeFile(cacheFile, JSON.stringify({ models: [model("gpt-local")] }));
  const catalog = new OpenAICodexModelCatalog(bundled, cacheFile, { credentials, fetch });
  async function signIn(accountId: string, access = `token-${accountId}`) {
    await credentials.modify(OPENAI_CODEX_PROVIDER, async () => ({
      type: "oauth", accountId, access, refresh: "refresh", expires: Date.now() + 60 * 60_000,
    }));
  }
  return { catalog, credentials, signIn };
}

describe("account-scoped Codex model discovery", () => {
  it("uses OAuth on a fixed endpoint and publishes only typed picker metadata", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ models: [
      { ...model("gpt-online"), baseUrl: "https://untrusted.invalid", headers: { Authorization: "not-a-token" } },
      { ...model("gpt-no-capability"), supports_reasoning_effort_updates: "true", use_responses_lite: false },
    ] }));
    const { catalog, signIn } = await fixture(fetch);
    expect((await catalog.refresh()).map(entry => entry.id)).toEqual(["gpt-5.6-sol", "gpt-local"]);
    expect(fetch).not.toHaveBeenCalled();
    await signIn("account-a");

    const first = catalog.refresh();
    expect(catalog.refresh()).toBe(first);
    const entries = await first;
    expect(entries.map(entry => entry.id)).toEqual(["gpt-5.6-sol", "gpt-online", "gpt-no-capability"]);
    expect(entries[1]?.baseUrl).toBe(bundled[0]?.baseUrl);
    expect(entries[1]?.headers).toBeUndefined();
    expect(getOpenAICodexModelCapabilities(entries[1]!)).toEqual({
      useResponsesLite: true, supportsReasoningEffortUpdates: true,
    });
    expect(getOpenAICodexModelCapabilities(entries[2]!)).toEqual({
      useResponsesLite: false, supportsReasoningEffortUpdates: false,
    });
    expect(await catalog.refresh()).toBe(entries);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://chatgpt.com/backend-api/codex/models?client_version=0.174.0");
    expect(init).toMatchObject({ method: "GET", redirect: "error" });
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe("Bearer token-account-a");
    expect(headers.get("chatgpt-account-id")).toBe("account-a");
  });

  it("suppresses the former snapshot on a credential change and on sign-out", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ models: [model("gpt-account-a")] }))
      .mockResolvedValueOnce(Response.json({ models: [model("gpt-account-b")] }));
    const { catalog, credentials, signIn } = await fixture(fetch);
    await signIn("account-a");
    expect((await catalog.refresh()).map(entry => entry.id)).toContain("gpt-account-a");

    await signIn("account-b");
    expect(catalog.getModels().map(entry => entry.id)).toEqual(["gpt-5.6-sol", "gpt-local"]);
    expect((await catalog.refresh()).map(entry => entry.id)).toEqual(["gpt-5.6-sol", "gpt-account-b"]);
    await credentials.delete(OPENAI_CODEX_PROVIDER);
    expect(catalog.getModels().map(entry => entry.id)).toEqual(["gpt-5.6-sol", "gpt-local"]);
    await catalog.refresh();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("drops an in-flight catalog when the credential is invalidated", async () => {
    const started = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<Response>();
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(() => {
      started.resolve();
      return reply.promise;
    });
    const { catalog, credentials, signIn } = await fixture(fetch);
    await signIn("account-a");
    const pending = catalog.refresh();
    await started.promise;
    catalog.invalidateRemote();
    await credentials.delete(OPENAI_CODEX_PROVIDER);
    reply.resolve(Response.json({ models: [model("gpt-stale")] }));
    expect((await pending).map(entry => entry.id)).toEqual(["gpt-5.6-sol", "gpt-local"]);
  });

  it("keeps the valid snapshot through oversized refresh failures and throttles retries", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const cancel = vi.fn();
    const oversizedBody = new ReadableStream<Uint8Array>({
      start: controller => controller.enqueue(new Uint8Array(4 * 1024 * 1024 + 1)),
      cancel,
    });
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ models: [model("gpt-account-a")] }))
      .mockResolvedValueOnce(new Response(oversizedBody))
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    const { catalog, signIn } = await fixture(fetch);
    await signIn("account-a");
    const valid = await catalog.refresh();
    now += 5 * 60_000;
    expect(await catalog.refresh()).toBe(valid);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(await catalog.refresh()).toBe(valid);
    expect(fetch).toHaveBeenCalledTimes(2);

    now += 60_000;
    expect((await catalog.refresh()).map(entry => entry.id)).toEqual(["gpt-5.6-sol", "gpt-local"]);
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});
