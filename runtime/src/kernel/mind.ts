/**
 * Universal Multi-Provider Mind Loop (`runtime/src/kernel/mind.ts`).
 *
 * Pure Node `fetch` implementation supporting:
 *   - Anthropic Messages API (`ANTHROPIC_API_KEY`, `claude-*`)
 *   - Google Gemini API (`GOOGLE_AI_API_KEY`, `gemini-*`)
 *   - OpenAI API (`OPENAI_API_KEY`, `gpt-*`)
 *   - Local OpenAI-compatible servers (`SOL27_LOCAL_URL`, `local-*` / `qwen*` / `llama*` / `mistral*`)
 *
 * Enforces `ScopeToken` tool access and `scanPublicEgress` on public doors.
 */
import { composeContext, scanPublicEgress, type ComposedContext } from './compose.ts'
import { getModelSpec, LOCAL_MLX_MODEL, LOCAL_MLX_URL, RECORD_DIR, type ModelSpec, type RoomId } from './config.ts'
import type { EncodedImage } from './media-cas.ts'
import { loadAgentManifest, resolveRoomSpecForAgent, roomHasCapability, type PracticeCapability } from './protocol.ts'
import { runTool, TOOL_DEFINITIONS, type ToolContext } from './tools.ts'

export interface ChatTurnInput {
  role: 'user' | 'assistant'
  text: string
  images?: Array<{ label: string; image: EncodedImage }>
}

export interface ToolTrace {
  name: string
  input: Record<string, unknown>
  ok: boolean
  summary: string
  data?: Record<string, unknown>
}

/**
 * Why the house handed a turn to its fallback model. A fixed class derived from the failure, never
 * the provider's error text (which can hold addresses or secrets).
 */
export type SwapReason = 'provider_error' | 'rate_limited' | 'provider_unavailable' | 'not_configured' | 'timeout'

/** A model swap inside one turn: the model the turn asked for, the model that spoke, and why. */
export interface ModelSwap {
  asked: string
  spoke: string
  reason: SwapReason
}

export interface SpeakParams {
  room: RoomId
  history: ChatTurnInput[]
  modelId?: string
  /** Set by the house when this call takes over a turn whose first model failed. */
  takeover?: { from: string; reason: SwapReason }
  trial?: boolean
  maxTokens?: number
  compound?: boolean
  declaredSpeaker?: string | null
  recordDir?: string
  signal?: AbortSignal
  fetchImpl?: typeof fetch
}

export interface SpeakResult {
  reply: string
  modelId: string
  provider: ModelSpec['provider']
  room: RoomId
  trial: boolean
  composed: ComposedContext
  tools: ToolTrace[]
  usage: {
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    calls: number
  }
  durationMs: number
  /** Set by `speakWithFailover` when the house swapped models inside this turn. */
  swap?: ModelSwap | null
}

/**
 * A provider's error body can echo request text, an address or a key, so it is never read into a
 * message or a log: the thrown error carries the provider label and the status code only (the
 * `(<status>)` shape `swapReasonFor` reads). The body is drained and dropped.
 */
async function discardBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel()
  } catch {
    // Nothing to drop
  }
}

/**
 * Read a 200 answer's JSON. A body that is not JSON is never quoted: the parser's message carries a
 * piece of it, so the thrown error names the provider and status only. An abort stays an abort.
 */
async function readAnswer<T>(res: Response, label: string, signal?: AbortSignal): Promise<T> {
  try {
    return (await res.json()) as T
  } catch (err) {
    if (signal?.aborted || (err as { name?: string })?.name === 'AbortError') throw err
    throw new Error(`${label} API error (${res.status}): unreadable answer`)
  }
}

function toolsForRoom(room: RoomId, recordDir: string): Array<Record<string, unknown>> {
  return (TOOL_DEFINITIONS as Array<Record<string, unknown>>).filter((def) => {
    const name = String(def.name ?? '')
    return name === 'recall' || roomHasCapability(room, name as PracticeCapability, { recordDir })
  })
}

async function runAnthropic(
  spec: ModelSpec,
  system: string,
  history: ChatTurnInput[],
  maxTokens: number,
  toolDefs: Array<Record<string, unknown>>,
  toolCtx: ToolContext | null,
  fetchImpl: typeof fetch,
  signal?: AbortSignal
): Promise<{ reply: string; tools: ToolTrace[]; usage: SpeakResult['usage'] }> {
  const apiKey = (process.env.ANTHROPIC_API_KEY || '').trim()
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not set.')

  const messages: Array<Record<string, unknown>> = history.map((h) => ({
    role: h.role,
    content: h.text,
  }))
  const tools: ToolTrace[] = []
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, calls: 0 }

  for (let round = 0; round < 5; round++) {
    const res = await fetchImpl('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: spec.id,
        max_tokens: Math.min(maxTokens, spec.maxTokens),
        system,
        messages,
        ...(toolDefs.length > 0 ? { tools: toolDefs } : {}),
      }),
      signal,
    })
    if (!res.ok) {
      await discardBody(res)
      throw new Error(`Anthropic API error (${res.status})`)
    }
    const data = await readAnswer<{
      content?: Array<Record<string, unknown>>
      stop_reason?: string
      usage?: Record<string, number>
    }>(res, 'Anthropic', signal)
    usage.calls++
    usage.inputTokens += Number(data.usage?.input_tokens ?? 0)
    usage.outputTokens += Number(data.usage?.output_tokens ?? 0)
    usage.cacheReadTokens += Number(data.usage?.cache_read_input_tokens ?? 0)
    usage.cacheWriteTokens += Number(data.usage?.cache_creation_input_tokens ?? 0)

    const blocks = Array.isArray(data.content) ? data.content : []
    const toolUses = blocks.filter((b) => b.type === 'tool_use')
    // With no tools given (or no context to run them in), a tool request is never acted on.
    if (toolUses.length === 0 || data.stop_reason !== 'tool_use' || toolDefs.length === 0 || !toolCtx) {
      const text = blocks
        .filter((b) => b.type === 'text' && typeof b.text === 'string')
        .map((b) => String(b.text))
        .join('\n')
        .trim()
      return { reply: text, tools, usage }
    }

    messages.push({ role: 'assistant', content: blocks })
    const toolResults: Array<Record<string, unknown>> = []
    for (const tu of toolUses) {
      const name = String(tu.name ?? '')
      const input = (tu.input && typeof tu.input === 'object' ? tu.input : {}) as Record<string, unknown>
      const out = await runTool(name, input, toolCtx)
      tools.push({ name, input, ok: out.ok, summary: out.summary, data: out.data })
      toolResults.push({
        type: 'tool_result',
        tool_use_id: tu.id,
        content: JSON.stringify(out),
      })
    }
    messages.push({ role: 'user', content: toolResults })
  }

  return { reply: '', tools, usage }
}

async function runGemini(
  spec: ModelSpec,
  system: string,
  history: ChatTurnInput[],
  maxTokens: number,
  fetchImpl: typeof fetch,
  signal?: AbortSignal
): Promise<{ reply: string; tools: ToolTrace[]; usage: SpeakResult['usage'] }> {
  const apiKey = (process.env.GOOGLE_AI_API_KEY || '').trim()
  if (!apiKey) throw new Error('GOOGLE_AI_API_KEY is not set.')
  const res = await fetchImpl(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(spec.id)}:generateContent`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: history.map((h) => ({
          role: h.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: h.text }],
        })),
        generationConfig: { maxOutputTokens: Math.min(maxTokens, spec.maxTokens) },
      }),
      signal,
    }
  )
  if (!res.ok) {
    await discardBody(res)
    throw new Error(`Gemini API error (${res.status})`)
  }
  const data = await readAnswer<{
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number }
  }>(res, 'Gemini', signal)
  const reply = (data.candidates?.[0]?.content?.parts ?? [])
    .map((p) => p.text ?? '')
    .join('\n')
    .trim()
  return {
    reply,
    tools: [],
    usage: {
      inputTokens: Number(data.usageMetadata?.promptTokenCount ?? 0),
      outputTokens: Number(data.usageMetadata?.candidatesTokenCount ?? 0),
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      calls: 1,
    },
  }
}

async function runOpenAiCompat(
  spec: ModelSpec,
  system: string,
  history: ChatTurnInput[],
  maxTokens: number,
  fetchImpl: typeof fetch,
  signal?: AbortSignal
): Promise<{ reply: string; tools: ToolTrace[]; usage: SpeakResult['usage'] }> {
  const hosted = spec.provider === 'openai'
  const label = hosted ? 'OpenAI' : 'OpenAI-compat'
  const baseUrl = hosted ? 'https://api.openai.com' : (process.env.SOL27_LOCAL_URL || LOCAL_MLX_URL).replace(/\/+$/, '')
  const apiKey = ((hosted ? process.env.OPENAI_API_KEY : process.env.SOL27_LOCAL_API_KEY) || '').trim()
  if (hosted && !apiKey) throw new Error('OPENAI_API_KEY is not set.')
  const model = hosted ? spec.id : (process.env.SOL27_LOCAL_MODEL || LOCAL_MLX_MODEL || spec.id).trim()
  const res = await fetchImpl(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify({
      model,
      [hosted ? 'max_completion_tokens' : 'max_tokens']: Math.min(maxTokens, spec.maxTokens),
      messages: [
        { role: 'system', content: system },
        ...history.map((h) => ({ role: h.role, content: h.text })),
      ],
    }),
    signal,
  })
  if (!res.ok) {
    await discardBody(res)
    throw new Error(`${label} API error (${res.status})`)
  }
  const data = await readAnswer<{
    choices?: Array<{ message?: { content?: string } }>
    usage?: { prompt_tokens?: number; completion_tokens?: number }
  }>(res, label, signal)
  return {
    reply: String(data.choices?.[0]?.message?.content ?? '').trim(),
    tools: [],
    usage: {
      inputTokens: Number(data.usage?.prompt_tokens ?? 0),
      outputTokens: Number(data.usage?.completion_tokens ?? 0),
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      calls: 1,
    },
  }
}

export async function speak(params: SpeakParams): Promise<SpeakResult> {
  const started = Date.now()
  const recordDir = params.recordDir ?? RECORD_DIR
  const agent = loadAgentManifest(recordDir)
  const roomSpec = resolveRoomSpecForAgent(params.room, agent)
  const resolvedModelId = params.modelId || roomSpec.defaultModel || agent.defaultModel || 'claude-opus-5-5'
  const spec = getModelSpec(resolvedModelId)
  const composed = composeContext({
    room: params.room,
    modelId: spec.id,
    trial: params.trial,
    compound: params.compound,
    declaredSpeaker: params.declaredSpeaker,
    takeover: params.takeover,
    recordDir,
  })
  const maxTokens = params.maxTokens ?? 1024
  const fetchImpl = params.fetchImpl ?? globalThis.fetch
  const toolCtx: ToolContext = {
    room: params.room,
    scope: composed.scope,
    modelId: spec.id,
    trial: Boolean(params.trial),
    recordDir,
    heardOutside: composed.scope.visibility === 'public',
  }
  const toolDefs = toolsForRoom(params.room, recordDir)

  let out: { reply: string; tools: ToolTrace[]; usage: SpeakResult['usage'] }
  if (spec.provider === 'anthropic') {
    out = await runAnthropic(spec, composed.systemPrompt, params.history, maxTokens, toolDefs, toolCtx, fetchImpl, params.signal)
  } else if (spec.provider === 'google') {
    out = await runGemini(spec, composed.systemPrompt, params.history, maxTokens, fetchImpl, params.signal)
  } else {
    out = await runOpenAiCompat(spec, composed.systemPrompt, params.history, maxTokens, fetchImpl, params.signal)
  }

  let reply = out.reply
  if (composed.scope.visibility === 'public' && reply) {
    const egress = scanPublicEgress(reply, recordDir)
    if (!egress.clean) {
      throw new Error(`Public egress blocked by record privacy markers: ${egress.hits.join(', ')}`)
    }
  }

  return {
    reply,
    modelId: spec.id,
    provider: spec.provider,
    room: params.room,
    trial: Boolean(params.trial),
    composed,
    tools: out.tools,
    usage: out.usage,
    durationMs: Date.now() - started,
  }
}

export interface AskAloneParams {
  modelId: string
  /** The house's own system text for this call (no record context is composed). */
  system: string
  /** One message, given as the person's side of the exchange. */
  prompt: string
  maxTokens?: number
  signal?: AbortSignal
  fetchImpl?: typeof fetch
}

/**
 * One model call with no tools and no composed context: the caller gives the whole system text and
 * one message. Nothing is written anywhere and no tool can run, whatever the answer asks for. Used
 * by dreaming (`dreaming.ts`), where nothing written in a note may make the model act.
 */
export async function askAlone(params: AskAloneParams): Promise<{ text: string; modelId: string }> {
  const spec = getModelSpec(params.modelId)
  const fetchImpl = params.fetchImpl ?? globalThis.fetch
  const maxTokens = params.maxTokens ?? 4096
  const history: ChatTurnInput[] = [{ role: 'user', text: params.prompt }]
  let out: { reply: string }
  if (spec.provider === 'anthropic') {
    out = await runAnthropic(spec, params.system, history, maxTokens, [], null, fetchImpl, params.signal)
  } else if (spec.provider === 'google') {
    out = await runGemini(spec, params.system, history, maxTokens, fetchImpl, params.signal)
  } else {
    out = await runOpenAiCompat(spec, params.system, history, maxTokens, fetchImpl, params.signal)
  }
  return { text: out.reply, modelId: spec.id }
}
