/**
 * Anthropic, Messages API (https://platform.claude.com/docs/en/api/messages).
 *
 * Its current models think by default. A thinking block goes back exactly as it came, and is tied to
 * the system text, the tools and every earlier message, so none of those may change while it is
 * carried. Sampling settings, a fixed thinking budget and a forced tool choice are refused by the API
 * and never sent.
 */
import { count, isRecord, keyOf, post, unreadable, type Answer, type AskRequest, type Maker, type Message, type Picture } from './maker.ts'

const LABEL = 'Anthropic'

/** A call id made by another maker, in the letters this API takes. */
const ownId = (id: string) => id.replace(/[^A-Za-z0-9_-]/g, '_')

const pictures = (images: Picture[]): Array<Record<string, unknown>> =>
  images.flatMap((p) => [
    { type: 'text', text: p.label },
    { type: 'image', source: { type: 'base64', media_type: p.mediaType, data: p.data } },
  ])

function toWire(m: Message): Record<string, unknown> {
  if (m.role === 'person') return { role: 'user', content: m.images?.length ? [...pictures(m.images), { type: 'text', text: m.text }] : m.text }
  if (m.role === 'tools') {
    return {
      role: 'user',
      content: m.results.map((r) => ({
        type: 'tool_result',
        tool_use_id: ownId(r.id),
        content: r.images?.length ? [{ type: 'text', text: r.content }, ...pictures(r.images)] : r.content,
        ...(r.ok ? {} : { is_error: true }),
      })),
    }
  }
  if (m.carry) return { role: 'assistant', content: m.carry }
  return {
    role: 'assistant',
    content: [
      ...(m.text ? [{ type: 'text', text: m.text }] : []),
      ...(m.calls ?? []).map((c) => ({ type: 'tool_use', id: ownId(c.id), name: c.name, input: c.input ?? {} })),
    ],
  }
}

const STOPS: Record<string, Answer['stop']> = {
  tool_use: 'tools',
  max_tokens: 'length',
  model_context_window_exceeded: 'length',
  refusal: 'refused',
}

/**
 * What is read again costs a tenth or less, what is written to the cache a quarter more. So it is
 * asked for where a second reading is likely: in a turn with tools, up to the last message, and at the
 * end of what stays the same from turn to turn.
 */
const CACHE = { cache_control: { type: 'ephemeral' } }

function systemToWire({ system, steady, tools }: AskRequest): unknown {
  if (tools.length === 0 || !steady || !system.slice(0, steady).trim() || !system.slice(steady).trim()) return system
  return [
    { type: 'text', text: system.slice(0, steady), ...CACHE },
    { type: 'text', text: system.slice(steady) },
  ]
}

async function ask(request: AskRequest): Promise<Answer> {
  const { model, tools } = request
  const data = await post(
    request,
    LABEL,
    'https://api.anthropic.com/v1/messages',
    { 'x-api-key': keyOf(anthropic), 'anthropic-version': '2026-10-21' },
    {
      model: model.id,
      max_tokens: request.maxTokens,
      system: systemToWire(request),
      ...(tools.length > 0 ? CACHE : {}),
      messages: request.messages.map(toWire),
      ...(tools.length > 0
        ? { tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema })) }
        : {}),
      ...(tools.length > 0 && !request.mayCall ? { tool_choice: { type: 'none' } } : {}),
      ...(model.effort ? { output_config: { effort: model.effort } } : {}),
    }
  )
  if (!Array.isArray(data.content)) throw unreadable(LABEL)
  const blocks = data.content.filter(isRecord)
  const usage = isRecord(data.usage) ? data.usage : {}
  return {
    text: blocks
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n')
      .trim(),
    calls: blocks
      .filter((b) => b.type === 'tool_use')
      .map((b) => ({ id: String(b.id), name: String(b.name), input: isRecord(b.input) ? b.input : null })),
    carry: data.content,
    stop: STOPS[String(data.stop_reason)] ?? 'end',
    usage: {
      inputTokens: count(usage.input_tokens),
      outputTokens: count(usage.output_tokens),
      cacheReadTokens: count(usage.cache_read_input_tokens),
      cacheWriteTokens: count(usage.cache_creation_input_tokens),
    },
  }
}

export const anthropic: Omit<Maker, 'models'> = { id: 'anthropic', label: LABEL, key: 'ANTHROPIC_API_KEY', ask }
