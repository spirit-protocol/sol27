/**
 * The tool `make_picture`: the agent makes a picture, looks at it, and changes it until it is right.
 *
 * It is there only while the agent's table gives the job "picture" a model: a maker's picture model,
 * which is paid for by the picture. What it makes is kept in the room like what it is shown there
 * (`shown.ts`), and becomes a work when `make_work` is given its file.
 */
import { isAbortError } from './failover.ts'
import { mostUsed, SHAPES } from './makers/draw.ts'
import { MakerError, type Picture } from './makers/index.ts'
import { modelFor } from './models.ts'
import { costOf, isSpent } from './money.ts'
import { counted } from './paid.ts'
import { fromRoom, isItsOwn, keepShown, MOST_AT_ONCE, openShown } from './shown.ts'
import { appendReceipt, type ToolContext, type ToolOutcome } from './tools.ts'

const MOST_A_TURN = 4
const TIMEOUT_MS = 180_000

export async function makePicture(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> {
  const no = (summary: string): ToolOutcome => ({ ok: false, summary })
  const prompt = String(input.prompt ?? '').trim()
  if (!prompt) return no('make_picture needs a prompt: what the picture is to show.')
  if (ctx.trial) return { ok: true, summary: '[trial] make_picture dry-run', data: { trial: true } }
  const names = Array.isArray(input.from) ? input.from.map(String) : []
  if (names.length > MOST_AT_ONCE) return no(`A picture can begin from ${MOST_AT_ONCE} others at most.`)
  const from: Picture[] = []
  for (const name of names) {
    const found = fromRoom(ctx.recordDir, ctx.room, name)
    if (!found?.mediaType.startsWith('image/')) return no(`There is no picture "${name}" in this room. Its file name stands beside the message it came with.`)
    from.push({ label: name, mediaType: found.mediaType, data: found.bytes.toString('base64') })
  }
  const shape = SHAPES.find((s) => s === input.shape) ?? 'square'

  if (isSpent(ctx.recordDir)) return no("Today's money is spent, so no picture was made.")
  if ((ctx.drawn ?? 0) >= MOST_A_TURN) return no(`${MOST_A_TURN} pictures were made in this turn, and that is the most. Go on from one of them in a later turn.`)
  ctx.drawn = (ctx.drawn ?? 0) + 1
  try {
    const painter = modelFor(ctx.recordDir, 'picture')
    const signal = AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), ...(ctx.signal ? [ctx.signal] : [])])
    const data = await counted(ctx.recordDir, painter, costOf(painter, mostUsed(from.length)), ctx.fetchImpl ?? globalThis.fetch, (paying) =>
      painter.maker.draw!({ model: painter.model, prompt, from, shape, signal, ...paying })
    )
    // Later turns name it in the house's own line, where nothing that came from outside may stand.
    const made = openShown([{ name: ctx.heardOutside ? 'a picture' : prompt.slice(0, 80), data }], true)
    if (typeof made === 'string') return no(`A picture was made and could not be kept: ${made}`)
    keepShown(ctx.recordDir, ctx.room, made)
    const [{ name, file, mediaType }] = made
    appendReceipt(ctx.recordDir, { tool: 'make_picture', room: ctx.room, file, modelId: painter.model.id, ...(names.every((n) => isItsOwn(ctx.recordDir, ctx.room, n)) ? {} : { fromShown: true }) }, ctx.room)
    return {
      ok: true,
      summary: `Made, and kept in this room as ${file}. This is how it came out.`,
      data: { file, name },
      images: [{ label: `${file}:`, mediaType, data }],
    }
  } catch (err) {
    ctx.signal?.throwIfAborted()
    if (isAbortError(err) || !(err instanceof MakerError)) throw err
    return no(err.reason === 'refused' ? 'The picture maker refused this one. No picture was made.' : `No picture was made: ${err.message}`)
  }
}
