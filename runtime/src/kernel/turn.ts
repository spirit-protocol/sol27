/**
 * Unified Turn Pipeline (`runtime/src/kernel/turn.ts`).
 *
 * Runs `speakWithFailover`, persists private-room transcripts strictly inside the active
 * `ScopeToken` (a turn that ends with nothing sent is kept as a silence row, never dropped; a turn
 * the house fails keeps the person's line, marked `houseFault`, and no line for the agent), commits what a private turn wrote into the record's Git history (one commit per
 * turn), and keeps public Open Door turns zero-disk-write by default.
 */
import { RECORD_DIR, type RoomId } from './config.ts'
import { isAbortError, ProviderCircuitBreaker, sharedBreaker, speakWithFailover, swapReasonFor } from './failover.ts'
import { speak, type ChatTurnInput, type ModelSwap, type SpeakResult } from './mind.ts'
import { loadAgentManifest, resolveRoomSpecForAgent, scopeForAgentRoom } from './protocol.ts'
import { appendReceipt, appendTranscriptTurn, commitLeftoverRoomMemory, commitRoomMemory, noteRoomWrite } from './tools.ts'

export interface RunTurnOptions {
  room: RoomId
  history: ChatTurnInput[]
  userMessage?: string
  speakerName?: string | null
  modelId?: string
  trial?: boolean
  maxTokens?: number
  compound?: boolean
  recordDir?: string
  breaker?: ProviderCircuitBreaker
  signal?: AbortSignal
  fetchImpl?: typeof fetch
  /**
   * Leave this turn's memory commit to the caller, who must call `commitRoomMemory` for the room
   * (used by the practice rhythm so its ledger line lands in the same commit as the turn).
   */
  deferMemoryCommit?: boolean
}

export interface RunTurnResult extends SpeakResult {
  /** True when this turn wrote its lines to the record (a private room, not a trial). */
  persisted: boolean
  /**
   * True when the turn ended with nothing sent (the model returned no words). A silent turn is a
   * valid outcome, not an error: in a private room it is recorded like any other turn.
   */
  silent: boolean
  /** The house swapped models inside this turn (asked, spoke, reason class), or null. */
  swap: ModelSwap | null
}

export async function runTurn(
  opts: RunTurnOptions,
  speakImpl: typeof speak = speak
): Promise<RunTurnResult> {
  const recordDir = opts.recordDir ?? RECORD_DIR
  const agent = loadAgentManifest(recordDir)
  const spec = resolveRoomSpecForAgent(opts.room, agent)
  const scope = scopeForAgentRoom(opts.room, agent, { compound: opts.compound })
  const modelId = opts.modelId || spec.defaultModel || agent.defaultModel || 'claude-opus-5-5'
  const isPublic = scope.visibility === 'public'

  const commitMemory = !opts.trial && !isPublic
  // The person's words: the explicit message, else the last history entry only when it is theirs
  // (an agent's line is never written back as if the person had said it).
  const lastTurn = opts.history[opts.history.length - 1]
  const userText = (opts.userMessage ?? (lastTurn?.role === 'user' ? lastTurn.text : '') ?? '').trim()
  // Leftovers from an unclean stop: committed once per record per process, before this turn writes.
  if (commitMemory) void commitLeftoverRoomMemory(recordDir)
  try {
    let modelThrew = false
    const watchedSpeak: typeof speak = async (params) => {
      try {
        return await speakImpl(params)
      } catch (err) {
        modelThrew = true
        throw err
      }
    }
    let result: SpeakResult
    try {
      result = await speakWithFailover(
        {
          room: opts.room,
          history: opts.history,
          modelId,
          trial: opts.trial,
          maxTokens: opts.maxTokens,
          compound: opts.compound,
          declaredSpeaker: opts.speakerName,
          recordDir,
          signal: opts.signal,
          fetchImpl: opts.fetchImpl,
        },
        opts.breaker ?? sharedBreaker,
        watchedSpeak
      )
    } catch (err) {
      // The house failed mid-turn: the person's words are kept, marked as a house fault, with no line
      // for the agent (this is not a silence of the agent's choosing). The error is thrown as before.
      if (commitMemory && userText) {
        try {
          appendTranscriptTurn({
            recordDir,
            room: opts.room,
            scope,
            role: 'user',
            text: userText,
            speaker: opts.speakerName ?? opts.room,
            modelId,
            houseFault: houseFaultFor(err, opts.signal, modelThrew),
          })
        } catch (writeErr) {
          const detail = (writeErr instanceof Error ? writeErr.message : String(writeErr)).split('\n')[0].slice(0, 200)
          process.stderr.write(`[sol27] could not keep the person's line after a house fault in room "${opts.room}": ${detail}\n`)
        }
      }
      throw err
    }

    const silent = !result.reply.trim()
    const swap = result.swap ?? null
    let persisted = false
    if (!opts.trial && !isPublic) {
      if (userText) {
        appendTranscriptTurn({
          recordDir,
          room: opts.room,
          scope,
          role: 'user',
          text: userText,
          speaker: opts.speakerName ?? opts.room,
          modelId: result.modelId,
        })
      }
      // A silent turn keeps the agent's side as a silence row: it names the model and holds no text.
      appendTranscriptTurn({
        recordDir,
        room: opts.room,
        scope,
        role: 'assistant',
        text: silent ? '' : result.reply,
        silent,
        speaker: agent.agentId,
        modelId: result.modelId,
        swap,
      })
      // The swap is also a fact of the turn in the record's receipts, committed with the turn.
      if (swap) {
        noteRoomWrite(
          recordDir,
          opts.room,
          appendReceipt(recordDir, { event: 'model_swap', room: opts.room, asked: swap.asked, spoke: swap.spoke, reason: swap.reason })
        )
      }
      persisted = true
    }
    return { ...result, persisted, silent, swap }
  } finally {
    // One commit per private turn for what it wrote, even when the model call threw after a tool
    // had written. Fire-and-forget: a failed commit never fails the person's turn (it is counted by
    // the git queue, logged to stderr, and retried with the room's next commit).
    if (commitMemory && !opts.deferMemoryCommit) void commitRoomMemory(recordDir, opts.room)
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
