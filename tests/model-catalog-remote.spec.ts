import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getOpenAICodexModelCapabilities, OpenAICodexModelCatalog } from "../src/model-catalog.ts";
import { OPENAI_CODEX_PROVIDER, OpenAICodexCredentialStore } from "../src/store.ts";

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
  const releaseFetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ tag_name: "rust-v0.185.1" }));
  const transport: typeof globalThis.fetch = (input, init) =>
    String(input).startsWith("https://api.github.com/") ? releaseFetch(input, init) : fetch(input, init);
  const catalog = new OpenAICodexModelCatalog({ credentials, fetch: transport });
  async function signIn(accountId: string, access = `token-${accountId}`) {
    await credentials.modify(OPENAI_CODEX_PROVIDER, async () => ({
      type: "oauth", accountId, access, refresh: "refresh", expires: Date.now() + 60 * 60_000,
    }));
  }
  return { catalog, credentials, signIn, releaseFetch };
}

describe("account-scoped Codex model discovery", () => {
  it("uses OAuth on a fixed endpoint and publishes only typed picker metadata", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ models: [
      { ...model("gpt-online"), baseUrl: "https://untrusted.invalid", headers: { Authorization: "not-a-token" },
        service_tiers: [{ id: "priority" }, { id: "invalid;tier" }, null] },
      { ...model("gpt-no-capability"), supports_reasoning_effort_updates: "true", use_responses_lite: false },
    ] }));
    const { catalog, signIn, releaseFetch } = await fixture(fetch);
    expect((await catalog.refresh()).map(entry => entry.id)).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    expect(releaseFetch).not.toHaveBeenCalled();
    await signIn("account-a");

    const first = catalog.refresh();
    expect(catalog.refresh()).toBe(first);
    const entries = await first;
    expect(entries.map(entry => entry.id)).toEqual(["gpt-online", "gpt-no-capability"]);
    expect(entries[0]?.baseUrl).toBe("https://chatgpt.com/backend-api");
    expect(entries[0]?.headers).toBeUndefined();
    expect(getOpenAICodexModelCapabilities(entries[0]!)).toEqual({
      useResponsesLite: true, supportsReasoningEffortUpdates: true, serviceTiers: ["priority"],
    });
    expect(getOpenAICodexModelCapabilities(entries[1]!)).toEqual({
      useResponsesLite: false, supportsReasoningEffortUpdates: false, serviceTiers: [],
    });
    expect(await catalog.refresh()).toBe(entries);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(releaseFetch).toHaveBeenCalledTimes(1);
    const [releaseUrl, releaseInit] = releaseFetch.mock.calls[0]!;
    expect(String(releaseUrl)).toBe("https://api.github.com/repos/openai/codex/releases/latest");
    expect(new Headers(releaseInit?.headers).has("authorization")).toBe(false);
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://chatgpt.com/backend-api/codex/models?client_version=0.185.1");
    expect(init).toMatchObject({ method: "GET", redirect: "error" });
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe("Bearer token-account-a");
    expect(headers.get("chatgpt-account-id")).toBe("account-a");
  });

  it("requires a valid GitHub tag on a cold start and reuses the last tag on a temporary failure", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () =>
      Response.json({ models: [model("gpt-online")] })
    );
    const { catalog, signIn, releaseFetch } = await fixture(fetch);
    releaseFetch.mockResolvedValueOnce(Response.json({ tag_name: "unexpected" }));
    await signIn("account-a");
    expect(await catalog.refresh()).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();

    now += 60_000;
    releaseFetch.mockResolvedValueOnce(Response.json({ tag_name: "rust-v0.186.0-alpha.1" }));
    expect((await catalog.refresh()).map(entry => entry.id)).toEqual(["gpt-online"]);

    now += 60 * 60_000;
    await signIn("account-a");
    releaseFetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect((await catalog.refresh()).map(entry => entry.id)).toEqual(["gpt-online"]);
    expect(fetch.mock.calls.map(([url]) => new URL(String(url)).searchParams.get("client_version")))
      .toEqual(["0.186.0", "0.186.0"]);
  });

  it("suppresses the former snapshot on a credential change and on sign-out", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ models: [model("gpt-account-a")] }))
      .mockResolvedValueOnce(Response.json({ models: [model("gpt-account-b")] }));
    const { catalog, credentials, signIn } = await fixture(fetch);
    await signIn("account-a");
    expect((await catalog.refresh()).map(entry => entry.id)).toContain("gpt-account-a");

    await signIn("account-b");
    expect(catalog.getModels().map(entry => entry.id)).toEqual([]);
    expect((await catalog.refresh()).map(entry => entry.id)).toEqual(["gpt-account-b"]);
    await credentials.delete(OPENAI_CODEX_PROVIDER);
    expect(catalog.getModels().map(entry => entry.id)).toEqual([]);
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
    expect((await pending).map(entry => entry.id)).toEqual([]);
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
    expect((await catalog.refresh()).map(entry => entry.id)).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});
