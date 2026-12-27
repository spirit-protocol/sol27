/**
 * The one shape every maker of models is called in (`runtime/src/kernel/makers/maker.ts`).
 *
 * A maker file (`anthropic.ts`, `google.ts`, ...) holds everything this program knows about that
 * maker and answers `ask` for ONE round. The tool loop lives in `mind.ts` and knows no maker.
 */

/** `long`: what everything costs in a request that reads more than `over` tokens, where a maker asks more for it. */
export interface Price {
  in: number
  out: number
  long?: { over: number; in: number; out: number }
}

export interface Model {
  id: string
  label: string
  /** The most tokens the model may write in one answer (its thinking included). */
  maxOutput: number
  seesImages: boolean
  takesTools: boolean
  /** It makes pictures (`draw`) and does not write (`ask`). */
  draws?: true
  /** US dollars per million tokens, or null when it costs nothing per token, or the price is not known. */
  price: Price | null
  /** How hard it is asked to think, in the maker's own word, where it has such a setting. */
  effort?: string
  notes: string
}

export interface Maker {
  /** One lower-case word. */
  id: string
  label: string
  /** The NAME of the environment variable holding its key. */
  key: string
  /** True when it can be called without a key. */
  keyOptional?: boolean
  models: Model[]
  /** For a model that is not in `models`: the model `id` names, or null when it is not one of its own. */
  find?(id: string): Model | null
  /** One round: one request, one answer. Throws a `MakerError`, or the caller's own abort. */
  ask(request: AskRequest): Promise<Answer>
  /** One picture, for a model that `draws` (`draw.ts`). Throws like `ask`. */
  draw?(request: import('./draw.ts').DrawRequest): Promise<string>
  /** One question, answered from the web (`search.ts`). Throws like `ask`. */
  search?(request: import('./search.ts').SearchRequest): Promise<import('./search.ts').Found>
}

export interface ToolDef {
  name: string
  description: string
  /** JSON Schema of the input (an object). */
  schema: Record<string, unknown>
}

export interface ToolCall {
  id: string
  name: string
  /** Null when the maker sent something that could not be read as an object. */
  input: Record<string, unknown> | null
}

/** A picture, or a paper as a PDF, with the line of text that goes before it. */
export interface Picture {
  label: string
  mediaType: string
  /** Base64. */
  data: string
}

export type Message =
  | { role: 'person'; text: string; images?: Picture[] }
  /**
   * What the agent said and asked for. `carry` is the maker's own content of that answer, given back
   * untouched in later rounds; without it the answer is told from `text` and `calls`.
   */
  | { role: 'agent'; text: string; calls?: ToolCall[]; carry?: unknown }
  /** Every result of one round, in the order of the calls. */
  | { role: 'tools'; results: Array<{ id: string; name: string; ok: boolean; content: string; images?: Picture[] }> }

export interface AskRequest {
  model: Model
  system: string
  messages: Message[]
  tools: ToolDef[]
  /**
   * False: the tools are still described (a maker may tie its earlier thinking to them) but the
   * model may not call one, so it has to speak.
   */
  mayCall: boolean
  maxTokens: number
  signal?: AbortSignal
  /** The only way out to the network. A maker file never reaches for one of its own. */
  fetchImpl: typeof fetch
  /**
   * Somebody is listening: the maker is asked to answer in pieces, and the words are told as they come.
   * The whole answer is returned as ever, and it is the one that counts. What this throws ends the call.
   */
  onText?: (words: string) => void
}

export interface Usage {
  /** Tokens read, those from a cache not counted here. */
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

export interface Answer {
  text: string
  calls: ToolCall[]
  carry: unknown
  stop: 'end' | 'tools' | 'length' | 'refused'
  usage: Usage
}

/** Why a call failed: a fixed word, never the maker's own text (which can hold addresses or secrets). */
export type FailureReason =
  | 'provider_error'
  | 'rate_limited'
  | 'provider_unavailable'
  | 'not_configured'
  | 'timeout'
  | 'refused'
  | 'cut_short'

/** What is said of a key that its maker does not know, after the maker's name. */
export const NOT_ACCEPTED = 'does not accept the key it was given'

export class MakerError extends Error {
  readonly reason: FailureReason
  constructor(message: string, reason: FailureReason) {
    super(message)
    this.name = 'MakerError'
    this.reason = reason
  }
}

/** The maker's key from the environment, or a refusal that names the variable. */
export function keyOf(maker: Pick<Maker, 'key'>): string {
  const key = (process.env[maker.key] || '').trim()
  if (!key) throw new MakerError(`${maker.key} is not set.`, 'not_configured')
  return key
}

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** A tool input written as JSON text, or null when it is not an object. */
export function readInput(text: unknown): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(String(text || '{}'))
    return isRecord(v) ? v : null
  } catch {
    return null
  }
}

export const count = (v: unknown): number => (Number.isFinite(Number(v)) ? Math.max(0, Number(v)) : 0)

export function unreadable(label: string, status = 200): MakerError {
  return new MakerError(`${label} API error (${status}): unreadable answer`, 'provider_error')
}

/** Takes one event of an answer in pieces. */
export type Take = (event: Record<string, unknown>) => void

/** The events of a `text/event-stream`, whatever way the network cut it. Each `data:` holds one JSON object. */
async function readEvents(body: ReadableStream<Uint8Array>, take: Take): Promise<void> {
  const text = new TextDecoder()
  let rest = ''
  for await (const bytes of body) {
    const lines = (rest + text.decode(bytes, { stream: true })).split('\n')
    rest = lines.pop()!
    for (const line of lines) {
      const data = line.startsWith('data:') ? line.slice(5).trim() : ''
      if (!data || data === '[DONE]') continue
      const event: unknown = JSON.parse(data)
      if (isRecord(event)) take(event)
    }
  }
}

/**
 * POST JSON and read a JSON object back. With `pieces`, an answer that comes as events goes to
 * `pieces.take`, and `pieces.whole` gives the object they make, or null when the end of it never came. An error body can echo the request, an address or a key, so
 * nothing of it is passed on: the error carries the maker's label and the status code only. Google says with a 400 that
 * a key is wrong, so a 400 is searched for that one word. An abort by the
 * caller is thrown as it is.
 */
export async function post(
  request: Pick<AskRequest, 'fetchImpl' | 'signal'>,
  label: string,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  pieces?: { take: Take; whole: () => Record<string, unknown> | null }
): Promise<Record<string, unknown>> {
  const { fetchImpl, signal } = request
  const failed = (err: unknown, otherwise: () => MakerError): unknown => {
    const name = (err as { name?: unknown } | null)?.name
    if (name === 'TimeoutError') return new MakerError(`${label} did not answer in time`, 'timeout')
    if (signal?.aborted || name === 'AbortError') return err
    return otherwise()
  }
  let res: Response
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal,
      // A redirect would carry the key and the words somewhere else.
      redirect: 'error',
    })
  } catch (err) {
    throw failed(err, () => new MakerError(`${label} could not be reached${url.startsWith('http:') ? ` at ${new URL(url).origin}` : ''}`, 'provider_unavailable'))
  }
  if (!res.ok) {
    const said = res.status === 400 ? await res.text().catch(() => '') : void (await res.body?.cancel().catch(() => {}))
    if (res.status === 401 || said?.includes('"API_KEY_INVALID"')) throw new MakerError(`${label} ${NOT_ACCEPTED} (${res.status}).`, 'not_configured')
    const reason: FailureReason =
      res.status === 429 ? 'rate_limited' : res.status >= 500 ? 'provider_unavailable' : 'provider_error'
    throw new MakerError(`${label} API error (${res.status})`, reason)
  }
  try {
    // A server that does not know of pieces answers whole.
    const inPieces = pieces && res.body && res.headers.get('content-type')?.includes('text/event-stream')
    if (inPieces) await readEvents(res.body!, pieces.take)
    const data: unknown = inPieces ? pieces.whole() : await res.json()
    if (isRecord(data)) return data
  } catch (err) {
    throw failed(err, () => (err instanceof MakerError ? err : unreadable(label, res.status)))
  }
  throw unreadable(label, res.status)
}
