/**
 * A model on this machine or network, behind a server that speaks the common "chat completions"
 * dialect. The address and the model's name are the house facts `localModelUrl` and `localModel`.
 *
 * `askChat` is that dialect alone: another maker with a compatible API needs only its address, its
 * key and its models around it.
 */
import { count, isRecord, MakerError, post, readInput, unreadable, type Answer, type AskRequest, type Maker, type Message, type Model } from './maker.ts'

function toWire(m: Message): Array<Record<string, unknown>> {
  if (m.role === 'person') {
    const pictures = (m.images ?? []).flatMap((p) => [
      { type: 'text', text: p.label },
      { type: 'image_url', image_url: { url: `data:${p.mediaType};base64,${p.data}` } },
    ])
    return [{ role: 'user', content: pictures.length > 0 ? [...pictures, { type: 'text', text: m.text }] : m.text }]
  }
  if (m.role === 'tools') return m.results.map((r) => ({ role: 'tool', tool_call_id: r.id, content: r.content }))
  if (m.carry) return [m.carry as Record<string, unknown>]
  const calls = (m.calls ?? []).map((c) => ({
    id: c.id,
    type: 'function',
    function: { name: c.name, arguments: JSON.stringify(c.input ?? {}) },
  }))
  return [{ role: 'assistant', content: m.text, ...(calls.length > 0 ? { tool_calls: calls } : {}) }]
}

export async function askChat(
  request: AskRequest,
  at: { label: string; url: string; key: string; model?: string }
): Promise<Answer> {
  const { tools } = request
  const data = await post(
    request,
    at.label,
    `${at.url}/v1/chat/completions`,
    at.key ? { authorization: `Bearer ${at.key}` } : {},
    {
      model: at.model ?? request.model.id,
      max_tokens: request.maxTokens,
      messages: [{ role: 'system', content: request.system }, ...request.messages.flatMap(toWire)],
      ...(tools.length > 0
        ? { tools: tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.schema } })) }
        : {}),
      ...(tools.length > 0 && !request.mayCall ? { tool_choice: 'none' } : {}),
    }
  )
  const choice: unknown = Array.isArray(data.choices) ? data.choices[0] : undefined
  if (!isRecord(choice) || !isRecord(choice.message)) throw unreadable(at.label)
  const message = choice.message
  const calls = (Array.isArray(message.tool_calls) ? message.tool_calls : [])
    .filter(isRecord)
    .map((c) => ({ id: String(c.id), f: isRecord(c.function) ? c.function : {} }))
    .map(({ id, f }) => ({ id, name: String(f.name), input: readInput(f.arguments) }))
  const usage = isRecord(data.usage) ? data.usage : {}
  const finish = choice.finish_reason
  return {
    text: typeof message.content === 'string' ? message.content.trim() : '',
    calls,
    carry: message,
    stop:
      finish === 'content_filter' || message.refusal
        ? 'refused'
        : finish === 'length'
          ? 'length'
          : calls.length > 0
            ? 'tools'
            : 'end',
    usage: {
      inputTokens: count(usage.prompt_tokens),
      outputTokens: count(usage.completion_tokens),
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    },
  }
}

const LABEL = 'Local model'
const PREFIX = 'local:'
/** Names that meant a local model before `local:` did; records still carry them. */
const OLDER = /^(?:local|qwen|llama|mistral)/i
const houseName = () => (process.env.SOL27_LOCAL_MODEL || '').trim()

export const local: Maker = {
  id: 'local',
  label: LABEL,
  key: 'SOL27_LOCAL_API_KEY',
  keyOptional: true,
  models: [],
  /** `local:<name>`, the name the house fact `localModel` gives, or an older name. */
  find(id: string): Model | null {
    const name = id.startsWith(PREFIX) ? id.slice(PREFIX.length) : id
    if (!name || (name === id && name !== houseName() && !OLDER.test(name))) return null
    return { id, label: `${name} (local)`, maxOutput: 16_000, seesImages: false, takesTools: true, price: null, notes: 'Runs on your own machine' }
  },
  ask(request) {
    const url = (process.env.SOL27_LOCAL_URL || 'http://127.0.0.1:8089').replace(/\/+$/, '')
    const model = request.model.id.startsWith(PREFIX) ? request.model.id.slice(PREFIX.length) : request.model.id
    if (!model) throw new MakerError('The local model has no name.', 'not_configured')
    return askChat(request, { label: LABEL, url, key: (process.env.SOL27_LOCAL_API_KEY || '').trim(), model })
  },
}
