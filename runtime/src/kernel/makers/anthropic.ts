/**
 * Anthropic, Messages API (https://platform.claude.com/docs/en/api/messages).
 *
 * Its current models think by default. A thinking block goes back exactly as it came, and is tied to
 * the system text, the tools and every earlier message, so none of those may change while it is
 * carried. Sampling settings, a fixed thinking budget and a forced tool choice are refused by the API
 * and never sent.
 */
import { count, isRecord, keyOf, post, unreadable, type Answer, type AskRequest, type Maker, type Message } from './maker.ts'

const LABEL = 'Anthropic'
const all = { maxOutput: 128_000, seesImages: true, takesTools: true }

/** A call id made by another maker, in the letters this API takes. */
const ownId = (id: string) => id.replace(/[^A-Za-z0-9_-]/g, '_')

function toWire(m: Message): Record<string, unknown> {
  if (m.role === 'person') return { role: 'user', content: m.text }
  if (m.role === 'tools') {
    return {
      role: 'user',
      content: m.results.map((r) => ({
        type: 'tool_result',
        tool_use_id: ownId(r.id),
        content: r.content,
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
      system: request.system,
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

export const anthropic: Maker = {
  id: 'anthropic',
  label: LABEL,
  key: 'ANTHROPIC_API_KEY',
  models: [
    { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', ...all, price: { in: 4, out: 20 }, effort: 'medium', notes: 'Long work and close conversation' },
    { id: 'claude-opus-5-6', label: 'Claude Opus 5.6', ...all, price: { in: 4, out: 20 }, effort: 'medium', notes: 'The newer Opus' },
    { id: 'claude-fable-5-2', label: 'Claude Fable 5.2', ...all, price: { in: 8, out: 40 }, effort: 'high', notes: 'The hardest reasoning; slower' },
    { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', ...all, price: { in: 2, out: 10 }, effort: 'medium', notes: 'Fast; good at a public door' },
    { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', ...all, price: { in: 0.1, out: 0.5 }, effort: 'medium', notes: 'Fastest and cheapest' },
  ],
  ask,
}
