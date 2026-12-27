/**
 * One turn of the agent's mind (`runtime/src/kernel/mind.ts`).
 *
 * The one tool loop: ask the model, run the tools it calls, give the results back, until it has
 * spoken. It knows no maker of models: those are in `makers/`, and which model plays is in the
 * agent's own table (`models.ts`). When a call fails, the agent's own spares take over, in its order
 * and even between two rounds: what was said and done so far goes along, so no tool runs twice.
 *
 * Enforces `ScopeToken` tool access and `scanPublicEgress` on public doors.
 */
import fs from 'node:fs'
import path from 'node:path'
import { composeContext, scanPublicEgress, type ComposedContext } from './compose.ts'
import { RECORD_DIR, type RoomId } from './config.ts'
import { isAbortError, isMakerDown, sharedBreaker, swapReasonFor, type ProviderCircuitBreaker } from './failover.ts'
import { costOf, isSpent, refuseIfSpent, spend } from './money.ts'
import { getModel, hasKey, MakerError, type Answer, type FailureReason, type FoundModel, type Message, type Picture, type ToolDef, type Usage } from './makers/index.ts'
import { forTheModel, HOUSE } from './material.ts'
import { modelFor, readTable, unsuitable } from './models.ts'
import { loadAgentManifest, scopeForAgentRoom } from './protocol.ts'
import { HOUSE_TOOLS, mayUse, onTheWay, runTool, TOOL_DEFINITIONS, type ToolContext, type ToolOutcome } from './tools.ts'

export interface ChatTurnInput {
  role: 'user' | 'assistant'
  text: string
  images?: Picture[]
  /** Something from outside the house came with it: a picture or a paper. */
  outside?: boolean
}

export interface ToolTrace {
  name: string
  input: Record<string, unknown>
  ok: boolean
  summary: string
  data?: Record<string, unknown>
}

/** Why the house handed a turn to a spare model. A fixed word, never the maker's error text. */
export type SwapReason = FailureReason

/** A model swap inside one turn: the model the turn asked for, the model that spoke, and why. */
export interface ModelSwap {
  asked: string
  spoke: string
  reason: SwapReason
}

export interface SpeakParams {
  room: RoomId
  history: ChatTurnInput[]
  /** The model this turn began with. Default: the room's own, from the agent's table. */
  modelId?: string
  trial?: boolean
  maxTokens?: number
  compound?: boolean
  declaredSpeaker?: string | null
  recordDir?: string
  signal?: AbortSignal
  fetchImpl?: typeof fetch
  breaker?: ProviderCircuitBreaker
  /** Longest wait for one call. */
  callTimeoutMs?: number
  /** Told what each answered call used, as it comes, so that a turn which fails later is counted too. */
  onUsage?: (usage: Usage) => void
  /**
   * Hears the answer while it is being said, in a private room only. `null`: what was said so far was on the way to a tool and is
   * not the answer. What it was told is provisional: the reply returned is the one that counts.
   */
  onText?: OnText
}

export type OnText = (words: string | null) => void

export interface SpeakResult {
  reply: string
  modelId: string
  /** The maker of the model that spoke. */
  provider: string
  room: RoomId
  trial: boolean
  composed: ComposedContext
  tools: ToolTrace[]
  usage: Usage & { calls: number }
  durationMs: number
  /** Set when a spare took over inside this turn. */
  swap?: ModelSwap | null
}

/** Room to write in one answer, thinking included: for private turns and work, and for public talk. */
export const PRIVATE_MAX_TOKENS = 16_000
export const PUBLIC_MAX_TOKENS = 4_096
/** Calls in one turn. The last is asked to speak and may call no tool. */
export const MAX_ROUNDS = 12
export const CALL_TIMEOUT_MS = 240_000

function toolsForRoom(room: RoomId, isPublic: boolean, recordDir: string, trial: boolean, skills: boolean): ToolDef[] {
  const builtIn = TOOL_DEFINITIONS.filter(
    (def) => def.name === 'recall' || (!isPublic && (def.name !== 'read_skill' || skills) && mayUse(def.name, room, recordDir))
  ).map((def) => ({ name: def.name, description: def.description, schema: def.input_schema }))
  const added = [...HOUSE_TOOLS].flatMap(([name, { added: tool }]) =>
    !trial && tool?.rooms.includes(room) ? [{ name, description: forTheModel(tool.description + (tool.more?.(room) ?? '')), schema: tool.input_schema }] : []
  )
  return [...builtIn, ...added]
}

/** The system text, and what is only true now (the clock, the model). That goes with the person's message, after all that stays the same from turn to turn: a maker's cache holds a beginning. */
interface SystemText {
  system: string
  now?: string
}

const withNow = (messages: Message[], now?: string): Message[] => {
  const last = messages.findLastIndex((m) => m.role === 'person')
  return messages.map((m, i) => (now && i === last && m.role === 'person' ? { ...m, text: `${HOUSE}${now}]\n\n${m.text}` } : m))
}

/** A picture's label can hold the title of a work, or a file's name. */
const withLabels = (images?: Picture[]) => (images?.length ? { images: images.map((p) => ({ ...p, label: forTheModel(p.label) })) } : {})

/** For a model that does not see: the line that went with each picture, and that there was one. */
function inWords(m: Message): Message {
  const told = (text: string, images: Picture[] = []) =>
    [text, ...images.map((p) => `[A picture you cannot see: ${p.label}]`)].join('\n')
  if (m.role === 'person') return { role: 'person', text: told(m.text, m.images) }
  if (m.role === 'tools') return { role: 'tools', results: m.results.map(({ images, ...r }) => ({ ...r, content: told(r.content, images) })) }
  return m
}

interface Played {
  text: string
  by: FoundModel
  tools: ToolTrace[]
  usage: SpeakResult['usage']
  swap: ModelSwap | null
}

/** Ask, run what is asked for, answer, until the agent has spoken; hand over to a spare when a call fails. */
async function play(opts: {
  place: string
  first: FoundModel
  /** Null: no table to take spares from. */
  recordDir: string | null
  /** The system text for the model about to play, told whom it took over from. */
  systemFor: (modelId: string, takeover?: { from: string; reason: SwapReason }) => SystemText
  history: Message[]
  /** In a public room, which has half of the day's money. */
  forStranger?: boolean
  tools: ToolDef[]
  useTool: (name: string, input: Record<string, unknown>, modelId: string) => Promise<ToolOutcome>
  maxTokens: number
  signal?: AbortSignal
  fetchImpl?: typeof fetch
  breaker?: ProviderCircuitBreaker
  callTimeoutMs?: number
  onUsage?: (usage: Usage) => void
  onText?: OnText
}): Promise<Played> {
  const { first, place, signal, tools, onText } = opts
  const breaker = opts.breaker ?? sharedBreaker
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  // Read once: a turn keeps the table it began with.
  const table = opts.recordDir === null ? null : readTable(opts.recordDir).table
  if (opts.recordDir !== null) refuseIfSpent(opts.recordDir, opts.forStranger)
  const messages = [...opts.history]
  const traces: ToolTrace[] = []
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, calls: 0 }

  let by = first
  let swap = null as ModelSwap | null
  const tried = new Set([first.model.id])
  let firstMakerDown = breaker.isOpen(first.maker.id)
  /** A refused turn is not carried to another maker. */
  let refusedBy = null as string | null

  const nextSpare = (): FoundModel | null => {
    for (const spare of table?.spares ?? []) {
      if (tried.has(spare.model)) continue
      if (spare.when === 'maker-down' && !firstMakerDown) continue
      if (table === null || unsuitable(table, place, spare.model)) continue
      const found = getModel(spare.model)
      if (refusedBy !== null && found.maker.id !== refusedBy) continue
      if (!hasKey(found.maker) || breaker.isOpen(found.maker.id)) continue
      return found
    }
    return null
  }
  const handTo = (spare: FoundModel, reason: SwapReason): void => {
    swap = { asked: first.model.id, spoke: spare.model.id, reason: swap?.reason ?? reason }
    by = spare
    tried.add(spare.model.id)
    // A carried answer belongs to the model that gave it, and to the system text it was given under.
    for (const [i, m] of messages.entries()) {
      if (m.role === 'agent' && m.carry !== undefined) messages[i] = { role: 'agent', text: m.text, calls: m.calls }
    }
  }

  // The first model's maker has been failing: go straight to a spare, if there is one.
  const waiting = firstMakerDown ? nextSpare() : null
  if (waiting) handTo(waiting, 'provider_unavailable')
  let system = opts.systemFor(by.model.id, swap ? { from: first.model.id, reason: swap.reason } : undefined)

  for (let round = 1; ; ) {
    signal?.throwIfAborted()
    const mayCall = round < MAX_ROUNDS && (round === 1 || opts.recordDir === null || !isSpent(opts.recordDir, opts.forStranger))
    const limit = AbortSignal.timeout(opts.callTimeoutMs ?? CALL_TIMEOUT_MS)
    let answer: Answer
    let heard = false
    try {
      answer = await by.maker.ask({
        model: by.model,
        system: forTheModel(system.system),
        messages: withNow(by.model.seesImages ? messages : messages.map(inWords), system.now).map((m) => (m.role === 'person' ? { ...m, text: forTheModel(m.text), ...withLabels(m.images) } : m)),
        tools,
        mayCall,
        maxTokens: Math.min(opts.maxTokens, by.model.maxOutput),
        signal: signal ? AbortSignal.any([signal, limit]) : limit,
        fetchImpl,
        ...(onText ? { onText: (words: string) => ((heard = true), onText(words)) } : {}),
      })
      usage.calls++
      for (const k of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const) usage[k] += answer.usage[k]
      opts.onUsage?.(answer.usage)
      if (opts.recordDir !== null) spend(opts.recordDir, costOf(by, answer.usage))
      if (answer.stop === 'refused') throw new MakerError(`${by.maker.label} refused this request`, 'refused')
      if (answer.stop === 'length' && !answer.text) {
        throw new MakerError(`${by.maker.label} ran out of room before it said anything`, 'cut_short')
      }
      breaker.recordSuccess(by.maker.id)
    } catch (err) {
      // A turn cut by a stop is not a failure of the maker: no spare, nothing counted.
      if (signal?.aborted || isAbortError(err)) throw err
      const reason = swapReasonFor(err)
      if (isMakerDown(reason)) {
        breaker.recordFailure(by.maker.id)
        if (by.maker.id === first.maker.id) firstMakerDown = true
      }
      if (reason === 'refused') refusedBy = by.maker.id
      // Somebody heard this answer begin: it is not begun a second time by another.
      const spare = heard ? null : nextSpare()
      if (!spare) throw err
      handTo(spare, reason)
      system = opts.systemFor(spare.model.id, { from: first.model.id, reason: swap!.reason })
      continue
    }

    // Calls are run only from a whole answer that was allowed to make them. A cut one may hold half a call.
    if (answer.stop !== 'tools' || answer.calls.length === 0 || tools.length === 0 || !mayCall) {
      return { text: answer.text, by, tools: traces, usage, swap }
    }
    if (heard) onText?.(null)
    const results = []
    for (const call of answer.calls) {
      signal?.throwIfAborted()
      let out: ToolOutcome = { ok: false, summary: 'The input of this call could not be read. Nothing was done.' }
      try {
        if (call.input) out = await opts.useTool(call.name, call.input, by.model.id)
      } catch (err) {
        // A tool that breaks is the house's trouble, not the maker's: the model hears it, and the turn goes on.
        signal?.throwIfAborted()
        console.error(`[tool] ${call.name} broke:`, (err as NodeJS.ErrnoException)?.code ?? (err as Error)?.name ?? 'unknown')
        out = { ok: false, summary: `${call.name} broke while it worked, and may not have finished. It was not tried again.` }
      }
      traces.push({ name: call.name, input: call.input ?? {}, ok: out.ok, summary: out.summary, data: out.data })
      const { images, ...told } = out
      results.push({ id: call.id, name: call.name, ok: out.ok, content: JSON.stringify(told, (_, v) => (typeof v === 'string' ? forTheModel(v) : v)), ...withLabels(images) })
    }
    messages.push({ role: 'agent', text: answer.text, calls: answer.calls, carry: answer.carry }, { role: 'tools', results })
    round++
  }
}

/** The talk so far. It begins with the person, and holds no empty lines (a silence said nothing). */
function talk(history: ChatTurnInput[]): Message[] {
  const said = history
    .filter((h) => h.text.trim())
    .map((h): Message => (h.role === 'user' ? { role: 'person', text: h.text, images: h.images } : { role: 'agent', text: h.text }))
  const start = said.findIndex((m) => m.role === 'person')
  return start < 0 ? said : said.slice(start)
}

export async function speak(params: SpeakParams): Promise<SpeakResult> {
  const started = Date.now()
  const recordDir = params.recordDir ?? RECORD_DIR
  const { room } = params
  const trial = Boolean(params.trial)
  const first = params.modelId ? getModel(params.modelId) : modelFor(recordDir, room)
  const scope = scopeForAgentRoom(room, loadAgentManifest(recordDir), { compound: params.compound })
  const isPublic = scope.visibility === 'public'
  // Most agents have none, and then nothing of it is loaded.
  const skills = !isPublic && fs.existsSync(path.join(recordDir, 'skills')) ? (await import('./skills.ts')).skillsBlock(recordDir, scope) : ''
  // Before its tools are listed: one that comes in the meantime is among them.
  const notReady = isPublic || trial ? '' : ((await onTheWay.look?.(room, params.signal)) ?? '')
  let composed!: ComposedContext
  const systemFor = (modelId: string, takeover?: { from: string; reason: SwapReason }): SystemText => {
    composed = composeContext({ room, modelId, trial, compound: params.compound, declaredSpeaker: params.declaredSpeaker, takeover, skills, notReady, recordDir })
    return isPublic ? { system: composed.systemPrompt } : { system: composed.stableSystemPrompt, now: composed.volatileSystemPrompt }
  }
  // One for the whole turn, so that a tool knows what the tools before it brought in from outside.
  const toolContext: ToolContext = { room, scope, modelId: first.model.id, trial, recordDir, heardOutside: isPublic || params.history.at(-1)?.outside === true, said: params.history.filter((m) => m.role === 'user').map((m) => m.text), signal: params.signal, fetchImpl: params.fetchImpl }
  const played = await play({
    place: room,
    forStranger: isPublic,
    first,
    recordDir,
    systemFor,
    history: talk(params.history),
    tools: toolsForRoom(room, isPublic, recordDir, trial, skills !== ''),
    useTool: (name, input, modelId) => {
      toolContext.modelId = modelId
      return runTool(name, input, toolContext)
    },
    maxTokens: params.maxTokens ?? (isPublic ? PUBLIC_MAX_TOKENS : PRIVATE_MAX_TOKENS),
    signal: params.signal,
    fetchImpl: params.fetchImpl,
    breaker: params.breaker,
    callTimeoutMs: params.callTimeoutMs,
    onUsage: params.onUsage,
    // What a public room says is checked whole before anybody hears a word of it.
    onText: isPublic ? undefined : params.onText,
  })

  if (isPublic && played.text) {
    const egress = scanPublicEgress(played.text, recordDir)
    if (!egress.clean) {
      throw new Error(`Public egress blocked by record privacy markers: ${egress.hits.join(', ')}`)
    }
  }
  if (played.swap) {
    const { asked, spoke, reason } = played.swap
    process.stderr.write(`[sol27] model swap in room "${room}": asked ${asked}, spoke ${spoke} (${reason})\n`)
  }

  return {
    reply: played.text,
    modelId: played.by.model.id,
    provider: played.by.maker.id,
    room,
    trial,
    composed,
    tools: played.tools,
    usage: played.usage,
    durationMs: Date.now() - started,
    swap: played.swap,
  }
}

export interface AskAloneParams {
  modelId: string
  /** The house's own system text for this call (no record context is composed). */
  system: string
  /** One message, given as the person's side of the exchange. */
  prompt: string
  /** The job asking, and the record whose spares may take over. Without them there are none. */
  job?: { place: string; recordDir: string }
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
  const played = await play({
    place: params.job?.place ?? 'alone',
    first: getModel(params.modelId),
    recordDir: params.job?.recordDir ?? null,
    systemFor: () => ({ system: params.system }),
    history: [{ role: 'person', text: params.prompt }],
    tools: [],
    useTool: async () => ({ ok: false, summary: 'No tools here.' }),
    maxTokens: params.maxTokens ?? PRIVATE_MAX_TOKENS,
    signal: params.signal,
    fetchImpl: params.fetchImpl,
  })
  return { text: played.text, modelId: played.by.model.id }
}
