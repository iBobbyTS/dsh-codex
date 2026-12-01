import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { describe, expect, it } from "vitest";
import { createOpenAICodexAdapter } from "../src/adapter.ts";
import { parseOpenAICodexModels } from "../src/model-catalog.ts";
import { OpenAICodexCredentialStore } from "../src/store.ts";

function catalog(...slugs: string[]) {
  return parseOpenAICodexModels({
    models: slugs.map(slug => ({ slug, visibility: "list", display_name: "Remote name" })),
  });
}

describe("Codex model catalog", () => {
  it("ranks the newest family members before Daybreak and descending older models", () => {
    const models = catalog("gpt-5.5", "gpt-6.2-astra", "daybreak-2", "gpt-6-luna",
      "gpt-6.1-terra", "gpt-6.10-astra", "daybreak-10", "gpt-6.2-sol",
      "gpt-5.6-luna", "gpt-6.1-sol");
    expect(models.map(model => model.id)).toEqual([
      "gpt-6.10-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna",
      "daybreak-10", "daybreak-2", "gpt-6.2-astra", "gpt-6.1-sol", "gpt-5.6-luna", "gpt-5.5",
    ]);
  });

  it("applies display names and default windows by slug", () => {
    const models = catalog("daybreak-vision-pro", "gpt-6.2-astra", "gpt-6.2-sol",
      "gpt-6.1-terra", "gpt-6-luna", "gpt-5.5").map(({ id, name, contextWindow }) => [id, name, contextWindow]);
    expect(models).toEqual([
      ["gpt-6.2-astra", "GPT 6.2 Astra", 1_000_000],
      ["gpt-6.2-sol", "GPT 6.2 Sol", 1_000_000],
      ["gpt-6.1-terra", "GPT 6.1 Terra", 500_000],
      ["gpt-6-luna", "GPT 6 Luna", 300_000],
      ["daybreak-vision-pro", "Daybreak Vision Pro", 1_000_000],
      ["gpt-5.5", "Remote name", 1_000_000],
    ]);
  });

  it("filters non-chat, invalid and duplicate entries and only reads recognized metadata", () => {
    const model = { slug: "gpt-6-astra", visibility: "list", context_window: 272_000 };
    const models = parseOpenAICodexModels({ models: [
      null, { ...model, slug: "hidden", visibility: "hide" },
      { ...model, slug: "invalid slash/" },
      { ...model, slug: "image-only", input_modalities: ["image"] },
      { ...model, slug: "gpt-reserve" },
      { ...model, baseUrl: "https://untrusted.invalid", headers: { Authorization: "untrusted" },
        supported_reasoning_levels: [{ effort: "low" }, { effort: "max" }] },
      { ...model, max_output_tokens: 9_999 },
    ] });
    expect(models).toHaveLength(1);
    expect(models[0]).toMatchObject({
      id: "gpt-6-astra", contextWindow: 1_000_000, maxTokens: 128_000,
      baseUrl: "https://chatgpt.com/backend-api",
      thinkingLevelMap: { minimal: "low", medium: null, max: "max" },
    });
    expect(models[0]?.headers).toBeUndefined();
  });

  it("applies per-model overrides to new calls without changing prepared calls", async () => {
    const models = catalog("gpt-6-astra", "gpt-6.1-terra");
    const provider = { ...openaiCodexProvider(), getModels: () => models };
    let windows: Record<string, number> = {};
    const adapter = createOpenAICodexAdapter(
      new OpenAICodexCredentialStore(), () => undefined,
      () => ({ reasoningSummary: "auto", useWebSocketContextReuse: false, useNativeCompaction: false }),
      undefined, undefined, undefined, undefined, undefined, provider,
      { modelContextWindows: () => windows }
    );
    const first = await adapter.prepareCall("openai-codex", "gpt-6-astra");
    windows = { "gpt-6-astra": 750_000 };
    expect((await adapter.resolveModel("openai-codex", "gpt-6-astra")).context?.contextWindow).toBe(750_000);
    expect((await adapter.resolveModel("openai-codex", "gpt-6.1-terra")).context?.contextWindow).toBe(500_000);
    expect(first.model.context?.contextWindow).toBe(1_000_000);
  });
});
