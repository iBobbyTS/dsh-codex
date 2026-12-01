// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenAICodexSettings } from "../src/client/OpenAICodexSettings.tsx";
import { en } from "../src/client/locales.ts";
import type { OpenAICodexSettingsKey } from "../src/client/locales.ts";

function t(
  key: OpenAICodexSettingsKey,
  params: Record<string, unknown> = {}
): string {
  return Object.entries(params).reduce(
    (text, [name, value]) => text.replaceAll(`{${name}}`, String(value)),
    en[key]
  );
}

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("OpenAI Codex settings model catalog", () => {
  it("renders model toggles and persists the provider-ordered visible subset", async () => {
    const availableModels = [
      { id: "gpt-5.6-luna", name: "GPT-5.6 Luna", contextWindow: 272_000 },
      { id: "gpt-5.6-sol", name: "GPT-5.6 Sol", contextWindow: 272_000 },
    ];
    let selected = availableModels.map((model) => model.id);
    let contextWindow: number | null = null;
    let imageTools = {
      modifyReadImage: true,
      shareImagegenWithOtherModels: true,
      imageGenerationModel: "gpt-image-2",
    };
    let fastModeDefault = false;
    let useCodexSearch = false;
    let reasoningSummary = "auto";
    let automaticModelFallback = false;
    let authStatus = "signed-out";
    let proxy = { proxyMode: "off", proxyUrl: "" };
    const fetchMock = vi.fn(
      async (
        input: string | URL | Request,
        init?: RequestInit
      ): Promise<Response> => {
        const path = String(input);
        if (path.endsWith("/auth/status"))
          return json({ status: authStatus });
        if (path.endsWith("/auth/login")) {
          authStatus = "signing-in";
          const method = (JSON.parse(String(init?.body)) as { method: string }).method;
          return json(method === "device_code"
            ? { method, verificationUri: "https://auth.openai.com/codex/device", userCode: "ABCD-EFGH" }
            : { method, url: "https://auth.openai.com/oauth/authorize" });
        }
        if (path.endsWith("/auth/cancel")) {
          authStatus = "signed-out";
          return json({ ok: true });
        }
        if (path.endsWith("/image-tools")) {
          if (init?.method === "POST") {
            imageTools = {
              ...imageTools,
              ...(JSON.parse(String(init.body)) as Partial<typeof imageTools>),
            };
          }
          return json(imageTools);
        }
        if (path.endsWith("/response-api")) {
          if (init?.method === "POST") reasoningSummary = JSON.parse(String(init.body)).reasoningSummary;
          return json({
            reasoningSummary,
            useWebSocketContextReuse: false,
            useNativeCompaction: false,
          });
        }
        if (path.endsWith("/search-settings")) {
          if (init?.method === "POST") {
            useCodexSearch = (JSON.parse(String(init.body)) as { useCodexSearch: boolean }).useCodexSearch;
          }
          return json({ useCodexSearch });
        }
        if (path.endsWith("/fast-mode-default")) {
          if (init?.method === "POST") {
            const patch = JSON.parse(String(init.body)) as Partial<{
              fastModeDefault: boolean;
            }>;
            if (patch.fastModeDefault !== undefined)
              fastModeDefault = patch.fastModeDefault;
          }
          return json({ fastModeDefault });
        }
        if (path.endsWith("/model-fallback")) {
          if (init?.method === "POST") {
            const patch = JSON.parse(String(init.body)) as Partial<{
              automaticModelFallback: boolean;
            }>;
            if (patch.automaticModelFallback !== undefined)
              automaticModelFallback = patch.automaticModelFallback;
          }
          return json({ automaticModelFallback });
        }
        if (path.endsWith("/proxy")) {
          if (init?.method === "POST") {
            proxy = {
              ...proxy,
              ...(JSON.parse(String(init.body)) as Partial<typeof proxy>),
            };
          }
          return json(proxy);
        }
        if (path.endsWith("/models")) {
          if (init?.method === "POST") {
            const patch = JSON.parse(String(init.body));
            if (patch.models !== undefined) selected = patch.models;
            if (patch.modelContextWindow !== undefined) contextWindow = patch.modelContextWindow.tokens;
          }
          return json({ availableModels: availableModels.map(model => ({
            ...model,
            defaultContextWindow: model.contextWindow,
            contextWindow: model.id === "gpt-5.6-luna" && contextWindow !== null ? contextWindow : model.contextWindow,
          })), models: selected });
        }
        throw new Error(`unexpected settings request: ${path}`);
      }
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<OpenAICodexSettings t={t} />);
    const summary = screen.getByRole<HTMLSelectElement>("combobox", { name: en.reasoningSummary });
    await waitFor(() => expect(summary.disabled).toBe(false));
    expect([...summary.options].map(option => option.text)).toEqual(["Auto", "Concise", "Detailed", "None"]);
    expect(summary.value).toBe("auto");
    fireEvent.change(summary, { target: { value: "detailed" } });
    await waitFor(() => expect(summary.value).toBe("detailed"));
    expect(fetchMock).toHaveBeenCalledWith(
      "/plugins/dsh-openai-codex/response-api",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ reasoningSummary: "detailed" }) }),
    );
    const luna = await screen.findByRole<HTMLButtonElement>("switch", {
      name: /GPT-5\.6 Luna/u,
    });
    const sol = screen.getByRole<HTMLButtonElement>("switch", {
      name: /GPT-5\.6 Sol/u,
    });
    expect(screen.getAllByRole("columnheader").map(header => header.textContent))
      .toEqual([en.modelFieldId, en.modelFieldName, en.contextWindowInput, en.modelFieldEnabled]);
    expect(luna.getAttribute("aria-checked")).toBe("true");
    expect(sol.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(luna);
    await waitFor(() => {
      expect(luna.getAttribute("aria-checked")).toBe("false");
    });
    const modelPost = fetchMock.mock.calls.find(
      ([input, init]) =>
        String(input).endsWith("/models") && init?.method === "POST"
    );
    expect(modelPost).toBeDefined();
    expect(JSON.parse(String(modelPost?.[1]?.body))).toEqual({
      models: ["gpt-5.6-sol"],
    });

    const capacity = screen.getByRole<HTMLInputElement>("textbox", { name: /GPT-5\.6 Luna context window/u });
    expect(capacity.placeholder).toBe("272");
    fireEvent.change(capacity, { target: { value: "512" } });
    fireEvent.blur(capacity);
    await waitFor(() => expect(capacity.value).toBe("512"));
    expect(contextWindow).toBe(512_000);

    fireEvent.change(capacity, { target: { value: "" } });
    fireEvent.blur(capacity);
    await waitFor(() => expect(capacity.disabled).toBe(false));
    expect(contextWindow).toBeNull();
    expect(screen.getByText(en.modelWindowHint)).toBeDefined();

    const imageModel = await screen.findByRole<HTMLSelectElement>("combobox", {
      name: en.imageGenerationModel,
    });
    expect(imageModel.value).toBe("gpt-image-2");
    fireEvent.change(imageModel, {
      target: { value: "gpt-image-2.5-sunburst" },
    });
    await waitFor(() => {
      expect(imageTools.imageGenerationModel).toBe("gpt-image-2.5-sunburst");
      expect(imageModel.value).toBe("gpt-image-2.5-sunburst");
    });
    const imageModelPost = fetchMock.mock.calls.find(
      ([input, init]) =>
        String(input).endsWith("/image-tools") && init?.method === "POST"
    );
    expect(JSON.parse(String(imageModelPost?.[1]?.body))).toEqual({
      imageGenerationModel: "gpt-image-2.5-sunburst",
    });

    const scopedProxy = await screen.findByRole<HTMLButtonElement>("radio", {
      name: en.proxyModeScoped,
    });
    expect(scopedProxy.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(scopedProxy);
    await waitFor(() => {
      expect(proxy.proxyMode).toBe("scoped");
      expect(scopedProxy.getAttribute("aria-checked")).toBe("true");
    });
    const proxyUrl = screen.getByRole<HTMLInputElement>("textbox", {
      name: en.proxyUrl,
    });
    fireEvent.change(proxyUrl, {
      target: { value: "http://127.0.0.1:7890" },
    });
    fireEvent.click(screen.getByRole("button", { name: en.proxySave }));
    await waitFor(() => {
      expect(proxy.proxyUrl).toBe("http://127.0.0.1:7890");
    });
    const proxyPosts = fetchMock.mock.calls.filter(
      ([input, init]) =>
        String(input).endsWith("/proxy") && init?.method === "POST"
    );
    expect(JSON.parse(String(proxyPosts[0]?.[1]?.body))).toEqual({
      proxyMode: "scoped",
    });
    expect(JSON.parse(String(proxyPosts[1]?.[1]?.body))).toEqual({
      proxyUrl: "http://127.0.0.1:7890",
    });

    const fastModeToggle = await screen.findByRole<HTMLButtonElement>(
      "switch",
      { name: en.fastModeDefault }
    );
    expect(fastModeToggle.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText(en.fastModeDefaultHint)).toBeDefined();
    fireEvent.click(fastModeToggle);
    await waitFor(() => {
      expect(fastModeDefault).toBe(true);
      expect(fastModeToggle.getAttribute("aria-checked")).toBe("true");
    });
    const fastModePost = fetchMock.mock.calls.find(
      ([input, init]) =>
        String(input).endsWith("/fast-mode-default") &&
        init?.method === "POST"
    );
    expect(JSON.parse(String(fastModePost?.[1]?.body))).toEqual({
      fastModeDefault: true,
    });

    const searchToggle = await screen.findByRole<HTMLButtonElement>(
      "switch",
      { name: en.useCodexSearch }
    );
    expect(screen.getByText(en.useCodexSearchHint)).toBeDefined();
    await waitFor(() => { expect(searchToggle.disabled).toBe(false); });
    expect(searchToggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(searchToggle);
    await waitFor(() => {
      expect(searchToggle.getAttribute("aria-checked")).toBe("true");
      expect(useCodexSearch).toBe(true);
    });
    fireEvent.click(searchToggle);
    await waitFor(() => {
      expect(searchToggle.getAttribute("aria-checked")).toBe("false");
      expect(useCodexSearch).toBe(false);
    });

    const fallbackToggle = await screen.findByRole<HTMLButtonElement>(
      "switch",
      { name: en.automaticModelFallback }
    );
    expect(fallbackToggle.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText(en.automaticModelFallbackHint)).toBeDefined();
    fireEvent.click(fallbackToggle);
    await waitFor(() => {
      expect(automaticModelFallback).toBe(true);
      expect(fallbackToggle.getAttribute("aria-checked")).toBe("true");
    });
    const fallbackPost = fetchMock.mock.calls.find(
      ([input, init]) =>
        String(input).endsWith("/model-fallback") && init?.method === "POST"
    );
    expect(JSON.parse(String(fallbackPost?.[1]?.body))).toEqual({
      automaticModelFallback: true,
    });

    fireEvent.change(capacity, { target: { value: "1.0001" } });
    fireEvent.blur(capacity);
    expect(await screen.findByText(en.contextWindowInvalid)).toBeDefined();
    const windowPosts = fetchMock.mock.calls.filter(([input, init]) =>
      String(input).endsWith("/models") && init?.method === "POST" &&
      JSON.parse(String(init.body)).modelContextWindow !== undefined
    );
    expect(windowPosts.map(([, init]) => JSON.parse(String(init?.body)).modelContextWindow)).toEqual([
      { id: "gpt-5.6-luna", tokens: 512_000 },
      { id: "gpt-5.6-luna", tokens: null },
    ]);

    fireEvent.click(screen.getByRole("button", { name: en.loginBrowser }));
    const authorization = await screen.findByRole<HTMLAnchorElement>("link", { name: en.openAuthorizationPage });
    expect(authorization.href).toBe("https://auth.openai.com/oauth/authorize");
    expect(fetchMock.mock.calls.find(([input, init]) =>
      String(input).endsWith("/auth/login") && init?.method === "POST" &&
      JSON.parse(String(init.body)).method === "browser")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: en.cancelLogin }));
    await waitFor(() => { expect(authStatus).toBe("signed-out"); });
    fireEvent.click(screen.getByRole("button", { name: en.loginDeviceCode }));
    expect(await screen.findByText("ABCD-EFGH")).toBeDefined();
    expect(screen.getByRole<HTMLAnchorElement>("link", { name: "https://auth.openai.com/codex/device" }).href)
      .toBe("https://auth.openai.com/codex/device");
  });
});
