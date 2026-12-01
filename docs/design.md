# Design: OpenAI Codex subscription bundle

Status: implemented

English | [中文](design.zh.md)

## Scope

`dsh-codex` is a standard DeepSeek Harness bundle. It adds ChatGPT OAuth, the Codex model catalog with a client-side context-window override, a Codex standalone-search provider, browser account settings, an optional `read_image` URL extension, and `imagegen` without modifying dsh source code. The active dsh profile continues to own the agent loop, attachments, filesystem policy, tools, permissions, compaction, and Web composer.

## Authentication

The plugin retains pi-ai's Codex provider for model authentication and credential storage. Its Settings and TUI login paths implement the same browser and device-code exchanges with a provider-local fetch so the selected Codex proxy also covers initial OAuth requests; standalone CLI browser login still uses pi-ai's flow. Users can start login from Settings or the profile-local `dsh-codex` executable. Web auth routes trust loopback same-origin requests by default and admit remote pages only after their exact origin is added to a separate owner-controlled allowlist. They return `no-store` JSON and never expose tokens. The account page reads the fixed ChatGPT Codex usage endpoint without issuing a model request, converts server-reported usage into remaining-percentage bars, and includes exact credit or workspace-limit amounts only when those fields are present.

The terminal entry keeps command execution on the existing Cordis command service and contributes completion and scalar settings metadata through dsh-tui's optional public services. The main plugin's Loader ID is the only settings namespace; both front doors read and write the same volatile preferences. No dsh-tui or dsh-std runtime package is imported by the Web entry.

Credentials are stored as a versioned JSON document at `$DSH_HOME/.openai-codex-auth.json`. Writes are atomic and a cross-process lock covers login, refresh, and logout. This store is intentionally separate from `~/.codex/auth.json`; sharing a rotating refresh token between independently writing clients would make either client able to invalidate the other.

## Model adapter and compaction

The bundle constructs the public `PiAiAdapter` with the installed `openai-codex` provider and model catalog. Its credential resolver refreshes OAuth state and supplies the resulting bearer token as an explicit request credential. It does not discover ambient API keys or require a private dsh adapter helper. A per-session Fast Mode registry adds `service_tier: priority` only to requests for sessions whose Web composer toggle is enabled. On rc.7, the adapter also lifts the previous pi-ai replay envelope into the current response/block form while reading history, preserving native reasoning and tool metadata from existing sessions.

The account usage endpoint supplies quota windows, prepaid balance, workspace limits, and the existing recovery instructions. Observed Responses headers and WebSocket `codex.rate_limits` update account-bound quota windows. The Web host sends a same-origin invalidation so consumers reload the current status.

Automatic recovery remains disabled by default. Its existing hooks are still subject to DSH 0.2.2-rc.5’s fixed step selection.

Normal turns and `dsh-compaction-basic` therefore use the standard LLM service. Message conversion, streaming, tool calls, image attachment resolution, usage, overflow classification, encrypted reasoning replay, and cancellation remain adapter behavior. Codex requests always use `store: false`, so replay data and complete tool-call/result pairs stay in the Harness session rather than relying on server-persisted response ids.

The Settings document can hold one optional context-window capacity, analogous to Codex CLI's global `model_context_window`. The adapter wraps provider model discovery and replaces each descriptor's `contextWindow` for the next resolution without changing Responses payloads. This makes the same resolved capacity flow into the Web token meter, overflow detection, output-token clamping, and `dsh-compaction-basic` threshold. Null preserves each provider default. Because this is client-side policy rather than backend capability negotiation, the UI warns that a larger override cannot make the model accept more input.

With WebSocket context reuse disabled, ordinary calls use SSE. With reuse enabled, the plugin opens a scoped connection and prewarms it before inference. It sends `previous_response_id` only when the request options match and the input extends the cached prefix. A mismatch sends the full context. The routing token returned by Codex stays scoped to the current turn, account, and model. Models that advertise Responses Lite use its request format. Supported effort changes are recorded at the first step that adopts the selection and replayed as `configuration_update` items.

Native compaction intercepts calls with `GenerateOptions.purpose === 'compaction'`, removes the private summarizer instruction appended by `dsh-compaction-basic`, and follows Codex's V2 flow through the normal `codex/responses` stream. It appends a `compaction_trigger` input item and expects one encrypted `compaction` output item. Recent client messages and that output are wrapped in a plugin marker so the existing compaction transaction still owns range validation, events, and surface replacement. When an ordinary Codex payload is built, the adapter replaces that marker with the native items. Expansion is independent of the current toggle, so checkpoints survive restarts and remain usable after the experiment is disabled. A V2 failure is handled before events escape the provider and falls back to the ordinary SSE summarization call with the complete Harness compaction prompt.

The ChatGPT Codex route does not apply the ordinary Responses output-token limit. Compaction still uses the catalog context capacity and standard checkpoint replacement, but the configured summary token cap cannot be enforced server-side on this route.

## Images

Codex models inherit their declared input modalities from the provider catalog. The existing dsh Web composer already converts pasted or dropped images into durable attachments, so the browser plugin only adds account settings and does not replace the composer.

When enabled, the plugin installs an agent-scoped definition that shadows Harness's existing `read_image`. Its schema keeps `file_path` and adds a mutually exclusive `url` input. Local calls delegate to the original definition, preserving its filesystem provider, sandbox policy, observation events, validation, and remote-workspace behavior. URL calls reject embedded credentials and every local, private, documentation, multicast, or otherwise special network address. DNS is revalidated on each redirect and the accepted address is pinned for that hop. Downloads remain redirect- and byte-bounded, honor cancellation, detect PNG/JPEG/WebP/GIF signatures, and save through the attachment service before returning an image block. The exact routed model must declare image input.

Earlier `view_image` results remain readable after the standalone tool is removed. Harness replays the durable `tool/result` message and attachment reference directly; it does not require the current tool registry to contain the historical name. A model that attempts a new `view_image` call receives the ordinary unknown-tool result and can retry with `read_image`.

`imagegen` executes against the GPT Image route selected in live settings, independently of the current conversation model. The allowlist contains the official Codex default `gpt-image-2` plus the tested subscription routes `gpt-image-2.5`, `gpt-image-2.5-sunburst`, and `gpt-image-2.5-flare`; the default remains `gpt-image-2`. The caller must still declare image input because the tool result contains an image block used by the next model turn. A generation has no references; an edit accepts up to five workspace paths or the most recent one to five conversation image attachments. These two selectors are mutually exclusive. Path reads use `ctx.fs`; conversation references use the attachment store. Base64 data URLs exist only in the private provider request.

The hidden Luna Reserve descriptor retains Luna's image modality and request projection, so attachment admission and `read_image` continue to use the actual prepared route. Automatic fallback never changes the configured image-generation route, including when the conversation request is served by `gpt-reserve`.

The original PNG or GIF is written to the active workspace. `output_path` selects the destination or the plugin generates a unique name with the appropriate extension. A keyed `imagegen` tool view resolves the full attachment reference through its owning session. DSH normalizes a GIF to a static attachment preview. The tool preserves the provider’s request ID, generation ID, and image metadata when present. The local compatibility writer enforces the active sandbox policy. A failed workspace write leaves the attachment available.

Live settings persist the image model and two independent switches. `modifyReadImage` adds or removes the scoped `read_image` definition for every live agent; disabling it immediately restores the original Harness definition and schema. `shareImagegenWithOtherModels` controls whether another provider's vision model may execute `imagegen`; Codex vision models retain access. Both switches default to enabled.

## Search and session history

A live setting switches native Web tools to the shared `web_run` tool for every model once the current credential verifies against ChatGPT. The native definitions and their replacements use stable, step-gated registrations. Healthy Codex search hides both native Web tools. A request failure suppresses `web_run` and restores `web_fetch` for that session's current turn. `web_run` sends Codex's native command schema to the fixed standalone endpoint, preserves structured results and reference IDs, and supports cached, indexed and live modes.

Versions before 0.3.0 recorded the resolved request as `web/openai-codex-search-llm-request`. An external event written without `ignorable: true` cannot cross DSH's historical format migrations whose event inventory is frozen at build time, so 0.3.0 stops producing it. The retired name remains registered only for same-generation reads. `repair-session` validates an affected historical payload, substitutes a cardinality-preserving internal marker while the official format catalog remaps the Session, restores the original event with `ignorable: true`, validates the current artifact, and exclusively publishes a new current generation without changing its source.

The plugin writes neither the discontinued generic `web/search-model-request` event nor a private search-request sidecar. Harness's `tool/call` and `tool/result` remain the durable search history.

## Composition

`cordis.patch.yml` contributes one `llm-openai-codex` row, selects `openai-codex` / `gpt-5.6-sol` for new agents. A model saved in user settings still wins. Shell, filesystem, skills, MCP, subagents, permissions, attachments, compaction, and the `web_search` tool remain supplied by the chosen dsh profile.

## Consequences

A user can authenticate once per Harness home and use eligible Codex models, vision input, compaction, and Codex search without an OpenAI Platform API key. Removing the bundle does not delete credentials. ChatGPT plan eligibility, model access, quotas, OAuth behavior, and the standalone-search protocol remain provider-controlled and may change independently of this plugin.
