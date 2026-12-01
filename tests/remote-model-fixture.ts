const catalogModels = ["gpt-5.6-sol", "gpt-5.6-luna", "gpt-5.6-terra"];

export function remoteModelReply(input: URL | string | Request): Response | undefined {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.href === "https://api.github.com/repos/openai/codex/releases/latest") {
    return Response.json({ tag_name: "rust-v0.185.1" });
  }
  if (url.origin === "https://chatgpt.com" && url.pathname === "/backend-api/codex/models") {
    return Response.json({ models: catalogModels.map(slug => ({
      slug, visibility: "list", input_modalities: ["text", "image"],
      service_tiers: [{ id: "priority" }],
    })) });
  }
  return undefined;
}
