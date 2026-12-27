/**
 * How a maker's model makes a picture (`runtime/src/kernel/makers/draw.ts`): one request, one picture.
 * Loaded only when a picture is asked for.
 */
import { count, isRecord, keyOf, MakerError, post, unreadable, type Model, type Picture, type Usage } from './maker.ts'

export const SHAPES = ['square', 'wide', 'tall'] as const

export interface DrawRequest {
  model: Model
  prompt: string
  /** What it begins from: the picture to change, or others to go by. */
  from: Picture[]
  shape: (typeof SHAPES)[number]
  signal?: AbortSignal
  fetchImpl: typeof fetch
}

export interface Drawing {
  /** Base64. */
  data: string
  usage: Usage
}

function drawn(label: string, data: unknown, input: number, output: number, refused: boolean): Drawing {
  if (typeof data === 'string' && data) return { data, usage: { inputTokens: input, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0 } }
  throw refused ? new MakerError(`${label} refused to make it`, 'refused') : unreadable(label)
}

/** `generateContent`, for a model that answers with a picture (https://aistudio.google.com/docs/image-generation.md?generate-content=true). */
export async function drawWithGoogle({ model, prompt, from, shape, ...request }: DrawRequest): Promise<Drawing> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model.id)}:generateContent`
  const answer = await post(request, 'Google', url, { 'x-goog-api-key': keyOf({ key: 'GOOGLE_AI_API_KEY' }) }, {
    contents: [{ role: 'user', parts: [...from.map((p) => ({ inlineData: { mimeType: p.mediaType, data: p.data } })), { text: prompt }] }],
    generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: { square: '1:1', wide: '3:2', tall: '2:3' }[shape], imageSize: '1K' } },
  })
  const candidate: unknown = Array.isArray(answer.candidates) ? answer.candidates[0] : undefined
  const content = isRecord(candidate) && isRecord(candidate.content) ? candidate.content : {}
  const made = (Array.isArray(content.parts) ? content.parts.filter(isRecord) : []).findLast((p) => p.thought !== true && isRecord(p.inlineData))
  const usage = isRecord(answer.usageMetadata) ? answer.usageMetadata : {}
  const refused = !isRecord(candidate) || /SAFETY|PROHIBITED|RECITATION|BLOCKLIST|SPII/.test(String(candidate.finishReason))
  return drawn('Google', isRecord(made?.inlineData) && made.inlineData.data, count(usage.promptTokenCount), count(usage.candidatesTokenCount) + count(usage.thoughtsTokenCount), refused)
}

/** Images API (https://developers.openai.com/api/docs/guides/image-generation). It answers a refusal with a plain 400. */
export async function drawWithOpenAI({ model, prompt, from, shape, ...request }: DrawRequest): Promise<Drawing> {
  const url = `https://api.openai.com/v1/images/${from.length > 0 ? 'edits' : 'generations'}`
  const answer = await post(request, 'OpenAI', url, { authorization: `Bearer ${keyOf({ key: 'OPENAI_API_KEY' })}` }, {
    model: model.id,
    prompt,
    ...(from.length > 0 ? { images: from.map((p) => ({ image_url: `data:${p.mediaType};base64,${p.data}` })) } : {}),
    size: { square: '1024x1024', wide: '1536x1024', tall: '1024x1536' }[shape],
    quality: 'medium',
    output_format: 'jpeg',
  })
  const first: unknown = Array.isArray(answer.data) ? answer.data[0] : undefined
  const usage = isRecord(answer.usage) ? answer.usage : {}
  return drawn('OpenAI', isRecord(first) && first.b64_json, count(usage.input_tokens), count(usage.output_tokens), false)
}
