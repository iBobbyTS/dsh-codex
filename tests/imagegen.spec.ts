import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalAttachmentStore from '@deepseek-ai/dsh-attachment-local'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import SandboxedFileSystem from '@deepseek-ai/dsh-fs-sandbox'
import LlmRuntime, { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { Message } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import SessionProjectionRuntime from '@deepseek-ai/dsh-session-projection'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import WebRuntime from '@deepseek-ai/dsh-web'
import * as OpenAICodex from '../src/index.ts'
import { remoteModelReply } from './remote-model-fixture.ts'

const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64')
const GIF_1X1 = Buffer.from('47494638396101000100800000000000ffffff21f90401000000002c000000000100010000020244010021f90401000000002c00000000010001000002024401003b', 'hex')
const signal = new AbortController().signal

let workspace: string
let dshHome: string
let context: Context | undefined
let callCounter = 0

function accessToken(accountId: string): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'none' })}.${encode({
    'https://api.openai.com/auth': { chatgpt_account_id: accountId },
  })}.signature`
}

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'dsh-openai-codex-imagegen-'))
  dshHome = await mkdtemp(join(tmpdir(), 'dsh-openai-codex-imagegen-home-'))
  vi.stubEnv('DSH_HOME', dshHome)
  const store = new OpenAICodex.OpenAICodexCredentialStore()
  await store.modify(OpenAICodex.OPENAI_CODEX_PROVIDER, () => Promise.resolve({
    type: 'oauth',
    access: accessToken('image-account'),
    refresh: 'refresh-secret',
    expires: Date.now() + 3_600_000,
    accountId: 'image-account',
  }))
})

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await context?.fiber.dispose()
  context = undefined
  await rm(workspace, { recursive: true, force: true })
  await rm(dshHome, { recursive: true, force: true })
})

async function setup(
  config: OpenAICodex.Config = {},
  sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access',
): Promise<Context> {
  const ctx = new Context()
  context = ctx
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  if (sandboxMode === undefined) {
    await ctx.plugin(LocalFileSystem, { cwd: workspace })
  } else {
    await ctx.plugin(SessionProjectionRuntime)
    await ctx.plugin(SandboxPolicyService, { mode: sandboxMode, workspaceRoot: workspace })
    await ctx.plugin(SandboxedFileSystem, { cwd: workspace })
  }
  await ctx.plugin(LocalAttachmentStore, { dshHome })
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(WebRuntime)
  await ctx.plugin(OpenAICodex, config)
  vi.stubGlobal('fetch', async (input: URL | Request | string) => {
    const response = remoteModelReply(input)
    if (response === undefined) throw new Error(`Unexpected catalog request: ${input}`)
    return response
  })
  await ctx.llm.listModels(OpenAICodex.OPENAI_CODEX_PROVIDER)
  return ctx
}

function agent(
  messages: readonly Message[] = [],
  model = 'gpt-5.6-sol',
  provider = OpenAICodex.OPENAI_CODEX_PROVIDER,
): object {
  return {
    options: {},
    session: {
      id: 'imagegen-session',
      events: [],
      inheritedEventCount: 0,
      seq: 0,
      snapshotEvents: () => [],
      header: { cwd: workspace },
      deriveMessages: () => messages,
      requestHeader: () => ({ config: { provider, model } }),
      append: () => undefined,
    },
  }
}

async function generate(
  ctx: Context,
  args: Record<string, unknown>,
  messages: readonly Message[] = [],
  model = 'gpt-5.6-sol',
  provider = OpenAICodex.OPENAI_CODEX_PROVIDER,
) {
  const batch = await ctx.tools.execute({
    signal,
    calls: [{
      type: 'tool-call',
      id: ToolCallId(`imagegen-${++callCounter}`),
      name: OpenAICodex.IMAGEGEN_TOOL_NAME,
      arguments: JSON.stringify(args),
    }],
    agent: agent(messages, model, provider) as never,
  })
  const outcome = batch.results[0]
  if (outcome === undefined) throw new Error('imagegen tool batch returned no result')
  return outcome.result
}

function successfulFetch() {
  return vi.fn(async () => new Response(JSON.stringify({
    data: [{ b64_json: PNG_1X1.toString('base64') }],
  }), { status: 200, headers: { 'content-type': 'application/json' } }))
}

describe('imagegen', () => {
  it('uses an injected request transport for image generation', async () => {
    const requestFetch = successfulFetch()
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('global fetch must not run') }))
    const client = new OpenAICodex.OpenAICodexImageClient(
      new OpenAICodex.OpenAICodexCredentialStore(),
      requestFetch,
    )

    await expect(client.generate('A tiny red pixel', [], signal)).resolves.toEqual(PNG_1X1)
    expect(requestFetch).toHaveBeenCalledOnce()
    const [, init] = requestFetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(JSON.parse(String(init.body)).model)
      .toBe(OpenAICodex.OPENAI_CODEX_IMAGE_MODEL)
  })

  it('generates an attachment and optionally publishes the same PNG to the workspace', async () => {
    const ctx = await setup({ imageGenerationModel: 'gpt-image-2.5-sunburst' })
    const fetchMock = successfulFetch()
    vi.stubGlobal('fetch', fetchMock)

    const result = await generate(ctx, { prompt: 'A tiny red pixel', output_path: 'art/pixel.png' })

    expect(result.isError).toBe(false)
    expect(result.content.some(block => block.type === 'image')).toBe(true)
    expect(result.content.find(block => block.type === 'text')?.text).toContain('<output_path operation="create">')
    const view = ctx.tools.get(OpenAICodex.IMAGEGEN_TOOL_NAME)?.presentResult?.(
      { prompt: 'A tiny red pixel', output_path: 'art/pixel.png' },
      result,
    )
    expect(view).toMatchObject({
      card: 'generic',
      title: 'Generated image art/pixel.png',
      content: result.content,
    })
    expect(await readFile(join(workspace, 'art', 'pixel.png'))).toEqual(PNG_1X1)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe(OpenAICodex.OPENAI_CODEX_IMAGE_GENERATIONS_URL)
    const headers = new Headers(init.headers)
    expect(headers.get('authorization')).toBe(`Bearer ${accessToken('image-account')}`)
    expect(headers.get('chatgpt-account-id')).toBe('image-account')
    expect(headers.get('x-codex-image-turn-id')).toBeNull()
    expect(JSON.parse(init.body as string)).toEqual({
      prompt: 'A tiny red pixel',
      background: 'auto',
      model: 'gpt-image-2.5-sunburst',
      quality: 'auto',
      size: 'auto',
    })
  })

  it('saves under a unique workspace filename when output_path is omitted', async () => {
    const ctx = await setup()
    vi.stubGlobal('fetch', successfulFetch())

    const result = await generate(ctx, { prompt: 'A tiny red pixel' })

    expect(result.isError).toBe(false)
    const text = result.content.find(block => block.type === 'text')?.text ?? ''
    const match = text.match(/<output_path operation="create">([^<]+)<\/output_path>/u)
    expect(basename(match?.[1] ?? '')).toMatch(/^generated-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z-[0-9a-f]{8}\.png$/u)
    expect(await readFile(match?.[1] ?? 'missing')).toEqual(PNG_1X1)
  })

  it('saves the original GIF and keeps a readable static preview plus durable diagnostics', async () => {
    const ctx = await setup()
    const imageMetadata = { dimensions: { width: 1, height: 1 }, frames: [0, 1] }
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => Response.json({
      data: [{
        b64_json: GIF_1X1.toString('base64'),
        generation_id: 'gen-two-frame',
        image_metadata: imageMetadata,
      }],
    }, { headers: { 'x-codex-imagegen-request-id': 'req-imagegen-123' } }))
    vi.stubGlobal('fetch', fetchMock)

    const result = await generate(ctx, {
      prompt: 'Animate a tiny pixel',
      transparent_background: true,
      gif: { frame_count: 2, frame_duration_ms: 80 },
    })

    expect(result).toMatchObject({
      isError: false,
      meta: { sourceMediaType: 'image/gif', requestId: 'req-imagegen-123', generationId: 'gen-two-frame', imageMetadata },
    })
    const attachment = result.content.find(block => block.type === 'image')?.attachment
    if (attachment === undefined) throw new Error('expected a generated image attachment')
    expect(attachment.mediaType).not.toBe('image/gif')
    await expect(ctx.attachments.readImage(attachment)).resolves.toMatchObject({ ref: attachment })
    const text = result.content.find(block => block.type === 'text')?.text ?? ''
    expect(text).toContain('Static frame of the generated GIF')
    expect(text).not.toContain('req-imagegen-123')
    const path = text.match(/<output_path operation="create">([^<]+)<\/output_path>/u)?.[1]
    expect(basename(path ?? '')).toMatch(/^generated-.*\.gif$/u)
    expect(await readFile(path ?? 'missing')).toEqual(GIF_1X1)
    const [url, init] = fetchMock.mock.calls[0] ?? []
    expect(url).toBe(OpenAICodex.OPENAI_CODEX_IMAGE_GENERATIONS_URL)
    expect(JSON.parse(String(init?.body))).toMatchObject({
      background: 'transparent',
      output_format: 'gif',
      frame_count: 2,
      frame_duration_ms: 80,
    })
  })

  it('rejects invalid GIF timing and safely reports the upstream request ID on failures', async () => {
    const ctx = await setup()
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => Response.json(
      { error: { message: `Unavailable for ${accessToken('image-account')}` } },
      { status: 503, headers: { 'x-codex-imagegen-request-id': 'req-imagegen-failed' } },
    ))
    vi.stubGlobal('fetch', fetchMock)

    const invalid = await generate(ctx, { prompt: 'Animate this', gif: { frame_duration_ms: 1 } })
    expect(invalid).toMatchObject({ isError: true })
    expect(invalid.content.find(block => block.type === 'text')?.text).toContain('gif.frame_duration_ms')
    expect(fetchMock).not.toHaveBeenCalled()

    const result = await generate(ctx, { prompt: 'Animate this', gif: {}, transparent_background: false })
    expect(result.isError).toBe(true)
    const errorText = result.content.find(block => block.type === 'text')?.text
    expect(errorText).toContain('req-imagegen-failed')
    expect(errorText).toContain('[REDACTED]')
    expect(errorText).not.toContain(accessToken('image-account'))
    const [, init] = fetchMock.mock.calls[0] ?? []
    expect(JSON.parse(String(init?.body))).toEqual({
      prompt: 'Animate this',
      background: 'opaque',
      output_format: 'gif',
      model: OpenAICodex.OPENAI_CODEX_IMAGE_MODEL,
      quality: 'auto',
      size: 'auto',
    })
  })

  it('reads reference paths through ctx.fs and sends data URLs only inside the provider request', async () => {
    const ctx = await setup()
    await writeFile(join(workspace, 'reference.png'), PNG_1X1)
    const fetchMock = successfulFetch()
    vi.stubGlobal('fetch', fetchMock)

    const result = await generate(ctx, {
      prompt: 'Keep the composition and change the color',
      referenced_image_paths: ['reference.png'],
    })

    expect(result.isError).toBe(false)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe(OpenAICodex.OPENAI_CODEX_IMAGE_EDITS_URL)
    const body = JSON.parse(init.body as string) as { images: Array<{ image_url: string }> }
    expect(body.images).toEqual([{ image_url: `data:image/png;base64,${PNG_1X1.toString('base64')}` }])
  })

  it('can use recent conversation image attachments without model-supplied bytes', async () => {
    const ctx = await setup()
    const ref = await ctx.attachments.saveImage({ data: PNG_1X1, mediaType: 'image/png', name: 'prior.png' })
    const messages = [createUserMessage({
      content: [{ type: 'image', attachment: ref }],
      source: { kind: 'user' },
    })]
    const fetchMock = successfulFetch()
    vi.stubGlobal('fetch', fetchMock)

    const result = await generate(ctx, {
      prompt: 'Make a variation',
      num_last_images_to_include: 1,
    }, messages)

    expect(result.isError).toBe(false)
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    const body = JSON.parse(init.body as string) as { images: Array<{ image_url: string }> }
    expect(body.images[0]?.image_url).toBe(`data:image/png;base64,${PNG_1X1.toString('base64')}`)
  })

  it('rejects ambiguous reference selection before making a provider request', async () => {
    const ctx = await setup()
    const fetchMock = successfulFetch()
    vi.stubGlobal('fetch', fetchMock)

    const result = await generate(ctx, {
      prompt: 'Edit this',
      referenced_image_paths: ['one.png'],
      num_last_images_to_include: 1,
    })

    expect(result.isError).toBe(true)
    expect(result.content.find(block => block.type === 'text')?.text).toContain('provide only one')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('honors the setting that disables imagegen for another model provider', async () => {
    const ctx = await setup({ shareImagegenWithOtherModels: false })
    const fetchMock = successfulFetch()
    vi.stubGlobal('fetch', fetchMock)

    const result = await generate(ctx, { prompt: 'A tiny pixel' }, [], 'vision-model', 'another-provider')

    expect(result.isError).toBe(true)
    expect(result.content.find(block => block.type === 'text')?.text).toContain('disabled for models outside')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('keeps image generation available on the backend-authorized Luna Reserve route', async () => {
    const ctx = await setup({ shareImagegenWithOtherModels: false })
    const fetchMock = successfulFetch()
    vi.stubGlobal('fetch', fetchMock)

    const result = await generate(ctx, { prompt: 'A tiny pixel' }, [], OpenAICodex.OPENAI_CODEX_LUNA_RESERVE_MODEL)

    expect(result.isError).toBe(false)
    expect(result.content.some(block => block.type === 'image')).toBe(true)
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('keeps the attachment but refuses output_path under a read-only filesystem policy', async () => {
    const ctx = await setup({}, 'read-only')
    vi.stubGlobal('fetch', successfulFetch())

    const result = await generate(ctx, { prompt: 'A tiny pixel', output_path: 'blocked.png' })

    expect(result.isError).toBe(false)
    expect(result.content.some(block => block.type === 'image')).toBe(true)
    expect(result.content.find(block => block.type === 'text')?.text).toContain('read-only mode')
    await expect(readFile(join(workspace, 'blocked.png'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
