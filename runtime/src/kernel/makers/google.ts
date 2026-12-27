/**
 * Google, Gemini API, `generateContent`
 * (https://aistudio.google.com/docs/function-calling.md?generate-content=true).
 *
 * A part that came with a `thoughtSignature` goes back exactly as it came. In the turn under way the
 * first call of every step must carry one, or the API answers 400.
 */
import { randomUUID } from 'node:crypto'
import { count, isRecord, keyOf, MakerError, post, unreadable, type Answer, type AskRequest, type Maker, type Message, type Picture, type ToolCall } from './maker.ts'

const LABEL = 'Google'

/** What the docs give for a call another maker's model made, which has no signature of theirs. */
const NO_SIGNATURE = 'skip_thought_signature_validator'
/** Marks a call this API sent without an id: its result is sent back without one too. */
const NO_ID = 'unnamed-'

const idPart = (id: string) => (id.startsWith(NO_ID) ? {} : { id })

function resultObject(content: string, ok: boolean): Record<string, unknown> {
  return ok ? { result: content } : { error: content }
}

const picture = (p: Picture) => ({ inlineData: { mimeType: p.mediaType, data: p.data } })

function toWire(m: Message): Record<string, unknown> {
  if (m.role === 'person') {
    return { role: 'user', parts: [...(m.images ?? []).flatMap((p) => [{ text: p.label }, picture(p)]), { text: m.text }] }
  }
  if (m.role === 'tools') {
    return {
      role: 'user',
      parts: m.results.map((r) => ({
        functionResponse: {
          ...idPart(r.id),
          name: r.name,
          response: resultObject([r.content, ...(r.images ?? []).map((p) => p.label)].join('\n'), r.ok),
          ...(r.images?.length ? { parts: r.images.map(picture) } : {}),
        },
      })),
    }
  }
  if (m.carry) return m.carry as Record<string, unknown>
  return {
    role: 'model',
    parts: [
      ...(m.text ? [{ text: m.text }] : []),
      ...(m.calls ?? []).map((c, i) => ({
        functionCall: { ...idPart(c.id), name: c.name, args: c.input ?? {} },
        ...(i === 0 ? { thoughtSignature: NO_SIGNATURE } : {}),
      })),
    ],
  }
}

const REFUSED = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII'])

/** An answer in pieces is many answers with a few parts each. A part goes back as it came, so none are joined. */
function inPieces(onText: (words: string) => void) {
  const whole: Record<string, unknown> = {}
  const parts: Array<Record<string, unknown>> = []
  let candidate: Record<string, unknown> | null = null
  return {
    take(event: Record<string, unknown>) {
      if (event.error) throw new MakerError(`${LABEL} broke off its answer`, 'provider_unavailable')
      Object.assign(whole, event)
      const next: unknown = Array.isArray(event.candidates) ? event.candidates[0] : undefined
      if (!isRecord(next)) return
      candidate = { ...candidate, ...next }
      const more = isRecord(next.content) && Array.isArray(next.content.parts) ? next.content.parts.filter(isRecord) : []
      parts.push(...more)
      for (const p of more) if (typeof p.text === 'string' && p.text && p.thought !== true) onText(p.text)
    },
    whole() {
      if (!candidate) return whole
      return candidate.finishReason ? { ...whole, candidates: [{ ...candidate, content: { role: 'model', parts } }] } : null
    },
  }
}

async function ask(request: AskRequest): Promise<Answer> {
  const { model, tools, onText } = request
  const data = await post(
    request,
    LABEL,
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model.id)}:${onText ? 'streamGenerateContent?alt=sse' : 'generateContent'}`,
    { 'x-goog-api-key': keyOf(google) },
    {
      systemInstruction: { parts: [{ text: request.system }] },
      contents: request.messages.map(toWire),
      ...(tools.length > 0
        ? {
            tools: [
              {
                functionDeclarations: tools.map((t) => ({
                  name: t.name,
                  description: t.description,
                  parametersJsonSchema: t.schema,
                })),
              },
            ],
          }
        : {}),
      ...(tools.length > 0 && !request.mayCall ? { toolConfig: { functionCallingConfig: { mode: 'NONE' } } } : {}),
      generationConfig: {
        maxOutputTokens: request.maxTokens,
        ...(model.effort ? { thinkingConfig: { thinkingLevel: model.effort } } : {}),
      },
    },
    onText && inPieces(onText)
  )
  const meta = isRecord(data.usageMetadata) ? data.usageMetadata : {}
  const usage = {
    inputTokens: Math.max(0, count(meta.promptTokenCount) - count(meta.cachedContentTokenCount)),
    outputTokens: count(meta.candidatesTokenCount) + count(meta.thoughtsTokenCount),
    cacheReadTokens: count(meta.cachedContentTokenCount),
    cacheWriteTokens: 0,
  }
  const refused: Answer = { text: '', calls: [], carry: undefined, stop: 'refused', usage }
  const candidate: unknown = Array.isArray(data.candidates) ? data.candidates[0] : undefined
  if (!isRecord(candidate)) {
    if (isRecord(data.promptFeedback) && data.promptFeedback.blockReason) return refused
    throw unreadable(LABEL)
  }
  const finish = String(candidate.finishReason ?? 'STOP')
  if (REFUSED.has(finish)) return refused
  if (finish !== 'STOP' && finish !== 'MAX_TOKENS') {
    // MALFORMED_FUNCTION_CALL and its like: nothing in the answer can be acted on.
    throw new MakerError(`${LABEL} ended its answer without a usable one`, 'provider_error')
  }
  const content = isRecord(candidate.content) ? candidate.content : {}
  const parts = Array.isArray(content.parts) ? content.parts.filter(isRecord) : []
  const calls: ToolCall[] = parts
    .map((p) => p.functionCall)
    .filter(isRecord)
    .map((c) => ({
      id: typeof c.id === 'string' && c.id ? c.id : `${NO_ID}${randomUUID()}`,
      name: String(c.name),
      input: c.args === undefined ? {} : isRecord(c.args) ? c.args : null,
    }))
  return {
    text: parts
      .filter((p) => typeof p.text === 'string' && p.thought !== true)
      .map((p) => p.text)
      .join('')
      .trim(),
    calls,
    carry: { ...content, role: 'model' },
    stop: finish === 'MAX_TOKENS' ? 'length' : calls.length > 0 ? 'tools' : 'end',
    usage,
  }
}

export const google: Omit<Maker, 'models'> = { id: 'google', label: LABEL, key: 'GOOGLE_AI_API_KEY', ask, draw: async (r) => (await import('./draw.ts')).drawWithGoogle(r) }
