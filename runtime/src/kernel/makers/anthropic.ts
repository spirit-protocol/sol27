/**
 * Anthropic, Messages API (https://platform.claude.com/docs/en/api/messages).
 *
 * Its current models think by default. A thinking block goes back exactly as it came, and is tied to
 * the system text, the tools and every earlier message, so none of those may change while it is
 * carried. Sampling settings, a fixed thinking budget and a forced tool choice are refused by the API
 * and never sent.
 */
import { count, isRecord, keyOf, MakerError, post, readInput, unreadable, type Answer, type AskRequest, type Maker, type Message, type Picture } from './maker.ts'

const LABEL = 'Anthropic'

/** A call id made by another maker, in the letters this API takes. */
const ownId = (id: string) => id.replace(/[^A-Za-z0-9_-]/g, '_')

const pictures = (images: Picture[]): Array<Record<string, unknown>> =>
  images.flatMap((p) => [
    { type: 'text', text: p.label },
    { type: p.mediaType === 'application/pdf' ? 'document' : 'image', source: { type: 'base64', media_type: p.mediaType, data: p.data } },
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
 * end of what the next turn sends again: the system text, and the talk before this message.
 */
const CACHE = { cache_control: { type: 'ephemeral' } }

function talkToWire(messages: Message[], hold: boolean): Array<Record<string, unknown>> {
  const before = messages.findLastIndex((m) => m.role === 'person') - 1
  return messages.map((m, i) => (hold && i === before && m.role === 'agent' && m.text ? { role: 'assistant', content: [{ type: 'text', text: m.text, ...CACHE }] } : toWire(m)))
}

/** An answer in pieces: each block begins, grows and ends, and the message around it grows with them. */
function inPieces(onText: (words: string) => void) {
  const blocks: Array<Record<string, unknown>> = []
  const inputs = new Map<Record<string, unknown>, string>()
  let message: Record<string, unknown> | null = null
  let ended = false
  return {
    take(event: Record<string, unknown>) {
      if (event.type === 'error') throw new MakerError(`${LABEL} broke off its answer`, 'provider_unavailable')
      if (event.type === 'message_start' && isRecord(event.message)) message = { ...event.message }
      if (event.type === 'message_stop') ended = true
      if (event.type === 'message_delta' && message) {
        Object.assign(message, event.delta, { usage: { ...(message.usage as object), ...(event.usage as object) } })
      }
      if (event.type === 'content_block_start' && isRecord(event.content_block)) {
        blocks[Number(event.index)] = { ...event.content_block }
        // The whole answer puts its texts on lines of their own.
        if (event.content_block.type === 'text' && blocks.some((b, i) => b.type === 'text' && i < Number(event.index))) onText('\n')
      }
      const block = blocks[Number(event.index)]
      const more = event.type === 'content_block_delta' && isRecord(event.delta) ? event.delta : {}
      if (!block) return
      if (more.type === 'text_delta') {
        block.text = `${block.text ?? ''}${more.text}`
        onText(String(more.text))
      }
      if (more.type === 'input_json_delta') inputs.set(block, (inputs.get(block) ?? '') + more.partial_json)
      if (more.type === 'thinking_delta') block.thinking = `${block.thinking ?? ''}${more.thinking}`
      if (more.type === 'signature_delta') block.signature = more.signature
    },
    whole() {
      for (const [block, json] of inputs) block.input = readInput(json)
      return ended && message ? { ...message, content: blocks } : null
    },
  }
}

async function ask(request: AskRequest): Promise<Answer> {
  const { model, tools, onText } = request
  const data = await post(
    request,
    LABEL,
    'https://api.anthropic.com/v1/messages',
    { 'x-api-key': keyOf(anthropic), 'anthropic-version': '2026-10-21' },
    {
      model: model.id,
      max_tokens: request.maxTokens,
      system: tools.length > 0 && request.system.trim() ? [{ type: 'text', text: request.system, ...CACHE }] : request.system,
      ...(tools.length > 0 ? CACHE : {}),
      messages: talkToWire(request.messages, tools.length > 0),
      ...(tools.length > 0
        ? { tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema })) }
        : {}),
      ...(tools.length > 0 && !request.mayCall ? { tool_choice: { type: 'none' } } : {}),
      ...(model.effort ? { output_config: { effort: model.effort } } : {}),
      ...(onText ? { stream: true } : {}),
    },
    onText && inPieces(onText)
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

export const anthropic: Omit<Maker, 'models'> = { id: 'anthropic', label: LABEL, key: 'ANTHROPIC_API_KEY', ask, search: async (r) => (await import('./search.ts')).searchWithAnthropic(r) }
