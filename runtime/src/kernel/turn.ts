/**
 * Unified Turn Pipeline (`runtime/src/kernel/turn.ts`).
 *
 * Runs `speakWithFailover`, persists private-room transcripts strictly inside the active
 * `ScopeToken` (a turn that ends with nothing sent is kept as a silence row, never dropped), commits what a private turn wrote into the record's Git history (one commit per
 * turn), and keeps public Open Door turns zero-disk-write by default.
 */
import { RECORD_DIR, type RoomId } from './config.ts'
import { ProviderCircuitBreaker, sharedBreaker, speakWithFailover } from './failover.ts'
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
  // Leftovers from an unclean stop: committed once per record per process, before this turn writes.
  if (commitMemory) void commitLeftoverRoomMemory(recordDir)
  try {
    const result = await speakWithFailover(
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
      speakImpl
    )

    const silent = !result.reply.trim()
    const swap = result.swap ?? null
    let persisted = false
    if (!opts.trial && !isPublic) {
      const userText = (opts.userMessage ?? opts.history[opts.history.length - 1]?.text ?? '').trim()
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
