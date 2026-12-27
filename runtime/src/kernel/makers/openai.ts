/**
 * OpenAI, Responses API (https://developers.openai.com/api/docs/guides/function-calling).
 *
 * Nothing is stored with them (`store: false`), so the reasoning comes back encrypted and the whole
 * `output` of an answer goes back into `input` as it came.
 */
import { count, isRecord, keyOf, MakerError, post, readInput, unreadable, type Answer, type AskRequest, type Maker, type Message, type Picture, type ToolDef } from './maker.ts'

const LABEL = 'OpenAI'

type Schema = Record<string, unknown>

/** Schema words strict mode takes (their "Supported schemas"). */
const STRICT_WORDS = new Set([
  'type', 'description', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'anyOf',
  'pattern', 'format', 'minLength', 'maxLength', 'multipleOf', 'minimum', 'maximum', 'exclusiveMinimum',
  'exclusiveMaximum', 'minItems', 'maxItems',
])

function orNull(s: Schema): Schema {
  if (typeof s.type !== 'string' && !Array.isArray(s.type)) return { anyOf: [s, { type: 'null' }] }
  const types = [s.type].flat()
  if (types.includes('null')) return s
  return { ...s, type: [...types, 'null'], ...(Array.isArray(s.enum) ? { enum: [...s.enum, null] } : {}) }
}

/**
 * The schema as strict mode wants it: every property required, no others allowed, an optional one
 * marked by allowing null. Null when a schema says something strict mode cannot.
 */
function strictSchema(schema: unknown, depth = 0): Schema | null {
  if (!isRecord(schema) || depth > 9 || Object.keys(schema).some((k) => !STRICT_WORDS.has(k))) return null
  const out: Schema = { ...schema }
  if ([schema.type].flat().includes('object')) {
    if (schema.additionalProperties !== undefined && schema.additionalProperties !== false) return null
    const props = schema.properties ?? {}
    if (!isRecord(props)) return null
    const required = Array.isArray(schema.required) ? schema.required : []
    const next: Record<string, Schema> = {}
    for (const [name, sub] of Object.entries(props)) {
      const s = strictSchema(sub, depth + 1)
      if (!s) return null
      next[name] = required.includes(name) ? s : orNull(s)
    }
    Object.assign(out, { properties: next, required: Object.keys(next), additionalProperties: false })
  }
  if ([schema.type].flat().includes('array')) {
    const items = strictSchema(schema.items, depth + 1)
    if (!items) return null
    out.items = items
  }
  if (schema.anyOf !== undefined) {
    if (depth === 0 || !Array.isArray(schema.anyOf)) return null
    const any = schema.anyOf.map((s) => strictSchema(s, depth + 1))
    if (any.some((s) => s === null)) return null
    out.anyOf = any
  }
  return out
}

/** Take out the nulls that only meant "not given", so the tool sees what its own schema describes. */
function withoutNulls(value: unknown, schema: unknown): unknown {
  if (!isRecord(schema)) return value
  if (Array.isArray(value)) return value.map((v) => withoutNulls(v, schema.items))
  if (!isRecord(value) || !isRecord(schema.properties)) return value
  const props = schema.properties
  const required = Array.isArray(schema.required) ? schema.required : []
  return Object.fromEntries(
    Object.entries(value)
      .filter(([k, v]) => v !== null || required.includes(k))
      .map(([k, v]) => [k, withoutNulls(v, props[k])])
  )
}

function toolToWire(t: ToolDef): Record<string, unknown> {
  const strict = strictSchema(t.schema)
  return { type: 'function', name: t.name, description: t.description, parameters: strict ?? t.schema, strict: strict !== null }
}

const words = (text: string): Schema => ({ type: 'input_text', text })
const pictures = (images: Picture[]): Schema[] =>
  images.flatMap((p) => {
    const url = `data:${p.mediaType};base64,${p.data}`
    return [words(p.label), p.mediaType === 'application/pdf' ? { type: 'input_file', filename: 'paper.pdf', file_data: url } : { type: 'input_image', image_url: url }]
  })

function toWire(m: Message): Array<Record<string, unknown>> {
  if (m.role === 'person') return [{ role: 'user', content: m.images?.length ? [...pictures(m.images), words(m.text)] : m.text }]
  if (m.role === 'tools') {
    return m.results.map((r) => ({
      type: 'function_call_output',
      call_id: r.id.slice(0, 64),
      output: r.images?.length ? [words(r.content), ...pictures(r.images)] : r.content,
    }))
  }
  if (m.carry) return m.carry as Array<Record<string, unknown>>
  return [
    ...(m.text ? [{ role: 'assistant', content: m.text }] : []),
    ...(m.calls ?? []).map((c) => ({
      type: 'function_call',
      call_id: c.id.slice(0, 64),
      name: c.name,
      arguments: JSON.stringify(c.input ?? {}),
    })),
  ]
}

async function ask(request: AskRequest): Promise<Answer> {
  const { model, tools, onText } = request
  // In pieces, the last event holds the whole answer.
  let whole: Record<string, unknown> | null = null
  const data = await post(
    request,
    LABEL,
    'https://api.openai.com/v1/responses',
    { authorization: `Bearer ${keyOf(openai)}` },
    {
      model: model.id,
      instructions: request.system,
      input: request.messages.flatMap(toWire),
      ...(tools.length > 0 ? { tools: tools.map(toolToWire) } : {}),
      ...(tools.length > 0 && !request.mayCall ? { tool_choice: 'none' } : {}),
      ...(model.effort ? { reasoning: { effort: model.effort } } : {}),
      store: false,
      include: ['reasoning.encrypted_content'],
      max_output_tokens: request.maxTokens,
      ...(onText ? { stream: true } : {}),
    },
    onText && {
      take(event) {
        if (event.type === 'response.output_text.delta') onText(String(event.delta))
        if (event.type === 'error') throw new MakerError(`${LABEL} broke off its answer`, 'provider_unavailable')
        if (isRecord(event.response) && /^response\.(completed|incomplete|failed)$/.test(String(event.type))) whole = event.response
      },
      whole: () => whole,
    }
  )
  if (!Array.isArray(data.output)) throw unreadable(LABEL)
  if (data.status === 'failed') throw new MakerError(`${LABEL} could not finish its answer`, 'provider_error')
  const items = data.output.filter(isRecord)
  const said = items
    .filter((i) => i.type === 'message')
    .flatMap((i) => (Array.isArray(i.content) ? i.content : []))
    .filter(isRecord)
  const calls = items
    .filter((i) => i.type === 'function_call')
    .map((i) => {
      const input = readInput(i.arguments)
      const schema = tools.find((t) => t.name === i.name)?.schema
      return { id: String(i.call_id), name: String(i.name), input: input && (withoutNulls(input, schema) as Record<string, unknown>) }
    })
  const cut = data.status === 'incomplete'
  const why = cut && isRecord(data.incomplete_details) ? data.incomplete_details.reason : null
  const usage = isRecord(data.usage) ? data.usage : {}
  const details = isRecord(usage.input_tokens_details) ? usage.input_tokens_details : {}
  const cached = count(details.cached_tokens)
  const written = count(details.cache_write_tokens)
  return {
    text: said
      .filter((c) => c.type === 'output_text' && typeof c.text === 'string')
      .map((c) => c.text)
      .join('\n')
      .trim(),
    calls,
    carry: data.output,
    stop:
      why === 'content_filter' || said.some((c) => c.type === 'refusal')
        ? 'refused'
        : cut
          ? 'length'
          : calls.length > 0
            ? 'tools'
            : 'end',
    usage: {
      inputTokens: Math.max(0, count(usage.input_tokens) - cached - written),
      outputTokens: count(usage.output_tokens),
      cacheReadTokens: cached,
      cacheWriteTokens: written,
    },
  }
}

export const openai: Omit<Maker, 'models'> = { id: 'openai', label: LABEL, key: 'OPENAI_API_KEY', ask, draw: async (r) => (await import('./draw.ts')).drawWithOpenAI(r), search: async (r) => (await import('./search.ts')).searchWithOpenAI(r) }
