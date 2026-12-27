/**
 * One turn (`runtime/src/kernel/turn.ts`).
 *
 * In a private room the person's words are on disk, and in the journal the next commit reads, before
 * anything else happens; if they cannot be saved the turn is refused and no model is called. What
 * came of the turn follows as its own line with the same `turnId`: the agent's words, its silence,
 * or the house's fault (a fixed class, no words). A process killed in between leaves the person's
 * line, committed at the next start, with no answer after it. Each turn is one commit. Public rooms
 * and trials write nothing. In a stopped house (`stop.ts`) the words are saved and nothing answers.
 */
import crypto from 'node:crypto'
import path from 'node:path'
import { mayBeShown, RECORD_DIR, type RoomId } from './config.ts'
import { isAbortError, ProviderCircuitBreaker, sharedBreaker, swapReasonFor } from './failover.ts'
import { speak, type ChatTurnInput, type ModelSwap, type OnText, type SpeakParams, type SpeakResult } from './mind.ts'
import { modelNameFor } from './models.ts'
import { loadAgentManifest, scopeForAgentRoom } from './protocol.ts'
import { alternating, findTurn, RECENT_CHARS, recentTalk } from './room-talk.ts'
import type { ShownInput } from './shown.ts'
import { HouseStopped, refuseIfStopped } from './stop.ts'
import { appendReceipt, appendTranscriptTurn, commitLeftoverRoomMemory, commitRoomMemory } from './tools.ts'

export interface RunTurnOptions {
  room: RoomId
  /**
   * What was said before, ending with the person's new line. Leave it out (with `userMessage`) and a
   * private room remembers itself: the turn loads that room's own recent talk (`recentTalk`).
   */
  history?: ChatTurnInput[]
  userMessage?: string
  /** What the person shows with these words: up to four photos or papers. Private rooms only. */
  pictures?: ShownInput[]
  speakerName?: string | null
  /**
   * The caller's own name for this turn, so sending it again (after a lost connection, say) stores
   * the person's words once and answers once. Private rooms only; default: a fresh id.
   */
  turnId?: string
  modelId?: string
  trial?: boolean
  maxTokens?: number
  compound?: boolean
  recordDir?: string
  breaker?: ProviderCircuitBreaker
  signal?: AbortSignal
  fetchImpl?: typeof fetch
  onUsage?: SpeakParams['onUsage']
  /** Hears the answer while it is being said (see `SpeakParams`). */
  onText?: OnText
  /**
   * Leave this turn's memory commit to the caller, who must call `commitRoomMemory` for the room
   * (used by the practice rhythm so its ledger line lands in the same commit as the turn).
   */
  deferMemoryCommit?: boolean
}

export interface RunTurnResult extends Omit<SpeakResult, 'composed' | 'provider'> {
  turnId: string
  /** True when this turn's lines are in the record (a private room, not a trial). */
  persisted: boolean
  /**
   * True when the turn ended with nothing sent (the model returned no words). A silent turn is a
   * valid outcome, not an error: in a private room it is recorded like any other turn.
   */
  silent: boolean
  /** The house swapped models inside this turn (asked, spoke, reason class), or null. */
  swap: ModelSwap | null
  /** The pictures the agent made in this turn. They lie in `rooms/<room>/shown/`. */
  made: Array<{ file: string; mediaType: string; label: string }>
}
const asMade = ({ name, file }: { name: string; file: string }): RunTurnResult['made'][number] => ({ file, mediaType: `image/${path.extname(file).slice(1).replace('jpg', 'jpeg')}`, label: name })

/** A turn the house would not begin. No model was called. The message is meant for the person. */
export class TurnRefused extends Error {
  readonly code: 'not_saved' | 'bad_turn_id' | 'turn_id_used' | 'cannot_be_shown'
  constructor(code: TurnRefused['code'], message: string) {
    super(message)
    this.name = 'TurnRefused'
    this.code = code
  }
}

const TURN_ID_RE = /^[A-Za-z0-9._-]{8,80}$/

/** Turns with a caller's `turnId` being answered now, so a second send waits for the same answer. */
const answering = new Map<string, Promise<RunTurnResult>>()

const firstLine = (err: unknown) => (err instanceof Error ? err.message : String(err)).split('\n')[0].slice(0, 200)

export async function runTurn(opts: RunTurnOptions, speakImpl: typeof speak = speak): Promise<RunTurnResult> {
  const recordDir = opts.recordDir ?? RECORD_DIR
  // Read once: a caller that changes its options object while the turn runs cannot move the turn's
  // writes to another room.
  const room = opts.room
  const agent = loadAgentManifest(recordDir)
  const scope = scopeForAgentRoom(room, agent, { compound: opts.compound })
  const modelId = opts.modelId ?? modelNameFor(recordDir, room)
  const keeps = !opts.trial && scope.visibility === 'private'
  // The person's words: the explicit message, else the last history entry only when it is theirs
  // (an agent's line is never written back as if the person had said it).
  const lastTurn = opts.history?.at(-1)
  const userText = (opts.userMessage ?? (lastTurn?.role === 'user' ? lastTurn.text : '') ?? '').trim()

  const turnId = opts.turnId ?? `turn-${crypto.randomUUID()}`
  if (!TURN_ID_RE.test(turnId)) {
    throw new TurnRefused('bad_turn_id', 'turnId must be 8 to 80 letters, digits, dots, dashes or underscores.')
  }
  const line = { recordDir, room, scope, turnId }
  // Loaded only when something is shown.
  const files = opts.pictures?.length ? await import('./shown.ts') : null
  if (files && (scope.visibility !== 'private' || !mayBeShown())) {
    throw new TurnRefused('cannot_be_shown', 'It cannot be shown pictures or papers here. For its private rooms its keeper can turn that on with: npm run house -- set pictures on, and restart it.')
  }
  const shown = files ? files.openShown(opts.pictures!) : []
  if (typeof shown === 'string') throw new TurnRefused('cannot_be_shown', shown)
  const running = `${path.resolve(recordDir)}\u0000${room}\u0000${turnId}`

  if (keeps) {
    // Leftovers from an unclean stop: committed once per record per process, before this turn writes.
    void commitLeftoverRoomMemory(recordDir)
    const before = opts.turnId ? findTurn(recordDir, room, turnId) : null
    if (before && (before.words ?? '') !== userText) {
      throw new TurnRefused('turn_id_used', 'This turnId was already used for another message in this room. Send this one with a new turnId.')
    }
    const same = before && answering.get(running)
    if (same) return same
    if (before && (before.answer || before.silent)) {
      refuseIfStopped(recordDir)
      return {
        ...{ turnId, room, reply: before.answer ?? '', silent: before.silent, persisted: true, trial: false, tools: [], durationMs: 0 },
        modelId: before.modelId ?? modelId ?? '',
        swap: before.swap as ModelSwap | null,
        made: before.made.map(asMade),
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, calls: 0 },
      }
    }
    if (userText && !before) {
      try {
        files?.keepShown(recordDir, room, shown)
        appendTranscriptTurn({ ...line, role: 'user', text: userText, speaker: opts.speakerName ?? room, modelId, shown })
      } catch (err) {
        process.stderr.write(`[sol27] a message in room "${room}" could not be saved, so its turn was refused: ${firstLine(err)}\n`)
        throw new TurnRefused(
          'not_saved',
          'Your message could not be saved, so it was not passed on and nobody has read it. Check that the disk has room and the record folder can be written, then send it again.'
        )
      }
    }
  }

  const answer = (async (): Promise<RunTurnResult> => {
    let modelThrew = false
    const watchedSpeak: typeof speak = async (params) => {
      refuseIfStopped(recordDir)
      try {
        return await speakImpl(params)
      } catch (err) {
        modelThrew = true
        throw err
      }
    }
    let result: SpeakResult
    try {
      const earlier = opts.history || scope.visibility === 'public' ? [] : recentTalk(recordDir, room, turnId, modelId?.startsWith('local:') ? RECENT_CHARS : undefined)
      let history = opts.history ?? alternating([...earlier, { role: 'user', text: userText }])
      if (files) {
        const { images, papers } = files.forModel(shown)
        const last = history.at(-1)!
        history = [...history.slice(0, -1), { ...last, text: last.text + papers, images, outside: true }]
      }
      result = await watchedSpeak({
        room,
        history,
        modelId,
        trial: opts.trial,
        maxTokens: opts.maxTokens,
        compound: opts.compound,
        declaredSpeaker: opts.speakerName,
        recordDir,
        signal: opts.signal,
        // Every request to a model goes through here, so a stop also ends a turn between tool rounds.
        fetchImpl: (...request) => {
          refuseIfStopped(recordDir)
          return (opts.fetchImpl ?? globalThis.fetch)(...request)
        },
        breaker: opts.breaker ?? sharedBreaker,
        onUsage: opts.onUsage,
        // A stop cuts an answer in the middle of a sentence.
        onText: opts.onText && ((words) => (refuseIfStopped(recordDir), opts.onText!(words))),
      })
      refuseIfStopped(recordDir)
    } catch (err) {
      // The house failed the turn: its own line says so, under the person's words, and there is no line
      // for the agent (this is not a silence of the agent's choosing). The error is thrown as before.
      if (keeps && userText) {
        try {
          appendTranscriptTurn({ ...line, role: 'house', modelId, houseFault: houseFaultFor(err, opts.signal, modelThrew) })
        } catch (writeErr) {
          process.stderr.write(`[sol27] could not write the house fault line in room "${room}": ${firstLine(writeErr)}\n`)
        }
      }
      if (err instanceof HouseStopped) throw new HouseStopped(turnId, keeps && userText !== '', err.said)
      throw err
    }

    const silent = !result.reply.trim()
    const swap = result.swap ?? null
    const made = (result.tools ?? []).flatMap((t) => (t.name === 'make_picture' && t.ok && t.data?.file ? [t.data as { name: string; file: string }] : []))
    if (keeps) {
      // A silent turn keeps the agent's side as a silence row: it names the model and holds no text.
      appendTranscriptTurn({ ...line, role: 'assistant', text: result.reply, silent, speaker: agent.agentId, modelId: result.modelId, swap, shown: made })
      // The swap is also a fact of the turn in the record's receipts, committed with the turn.
      if (swap) {
        appendReceipt(recordDir, { event: 'model_swap', room, turnId, asked: swap.asked, spoke: swap.spoke, reason: swap.reason }, room)
      }
    }
    return { ...result, turnId, persisted: keeps, silent, swap, made: made.map(asMade) }
  })()

  answering.set(running, answer)
  try {
    return await answer
  } finally {
    answering.delete(running)
    // One commit per private turn for what it wrote, even when the model call threw after a tool
    // had written. Fire-and-forget: a failed commit never fails the person's turn (it is counted by
    // the git queue, logged to stderr, and retried with the room's next commit).
    if (keeps && !opts.deferMemoryCommit) void commitRoomMemory(recordDir, room)
  }
}

/**
 * The class of a house fault, as a fixed word (the error's text is never copied): `stopped` when a
 * stop cut the turn, the provider reason class when the model call failed, `turn_error` otherwise
 * (a privacy or egress refusal included).
 */
export function houseFaultFor(err: unknown, signal: AbortSignal | undefined, modelThrew: boolean): string {
  if (signal?.aborted || isAbortError(err)) return 'stopped'
  if (!modelThrew) return 'turn_error'
  const msg = err instanceof Error ? err.message : String(err)
  if (/privacy|egress/i.test(msg)) return 'turn_error'
  return swapReasonFor(err)
}
