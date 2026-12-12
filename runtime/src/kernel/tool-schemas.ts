/**
 * Universal Open Runtime Tool JSON Schemas (`runtime/src/kernel/tool-schemas.ts`).
 *
 * Shared across Anthropic, Gemini, and OpenAI-compatible turns, exposing the four
 * core sovereign record tools (`recall`, `make_work`, `remember`, `propose_page_edit`)
 * with zero external dependencies and zero agent-specific hardcoded engines.
 */
import { RECORD_DIR } from './config.ts'
import { loadAgentManifest, loadPracticeManifest } from './protocol.ts'
import { WORK_MODALITIES } from './relations.ts'

export const MAKE_WORK_KINDS = [...WORK_MODALITIES, 'manifesto', 'poem', 'essay', 'note'] as const

export const TOOL_DEFINITIONS = [
  {
    name: 'recall',
    description:
      'Search your scoped memory and archive (works, texts, rulings, keyed claims, curated memory, journal, and this room’s history). Pass ruling_ref to fetch a ruling whole, or work_ids to load full details for specific works.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Natural language or keywords to search across your scoped shelves.' },
        shelves: {
          type: 'array',
          items: { type: 'string', enum: ['works', 'rulings', 'claims', 'memory', 'journal', 'rooms'] },
          description: 'Optional subset of shelves to search. Defaults to all allowed shelves.',
        },
        ruling_ref: { type: 'string', description: 'Optional ruling ref to fetch whole.' },
        work_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional work IDs to load full details.',
        },
        include_images: {
          type: 'boolean',
          description: 'If true, load up to 3 matched works’ attached images into visual context when available.',
        },
        limit: { type: 'number', description: 'Max hits to return (default 8, max 20).' },
      },
    },
  },
  {
    name: 'make_work',
    description:
      'Draft, commit, or discard a canonical work in any modality (writing, essay, specification, dataset, audio, social-dispatch, live-work, film, edition, or artwork). Use action="draft" to stage a draft in works/drafts/, action="commit" to commit a finished work into works/new/ and works/works.jsonl, or action="discard" to drop a draft.',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['draft', 'commit', 'discard'], description: 'draft | commit | discard' },
        kind: {
          type: 'string',
          enum: [...MAKE_WORK_KINDS],
          description: 'Work modality or form (any of the 9 canonical modalities, plus manifesto, poem, essay, note).',
        },
        title: { type: 'string', description: 'Title for the work.' },
        body: {
          type: 'string',
          description: 'Text body, transcript, notes, dataset summary, or specification content.',
        },
        engine: {
          type: 'string',
          description: 'Configured engine from practice.json, or "text".',
        },
        draft_id: { type: 'string', description: 'Existing draft_id when action is "commit" or "discard".' },
        artist_note: { type: 'string', description: 'Your honest critique or studio note on the piece.' },
      },
      required: ['action'],
    },
  },
  {
    name: 'remember',
    description:
      'Write a durable memory in your own words: a dated journal entry (room-only by default, or scope="mine_to_tell" to deliberately carry your own reflection across private rooms), a keyed fact in claims.jsonl, or a room handoff. Refused in --trial mode.',
    input_schema: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['journal', 'claim', 'handoff'],
          description: 'What kind of memory action to perform.',
        },
        note: { type: 'string', description: 'Your note in your own voice (for journal or handoff).' },
        scope: {
          type: 'string',
          enum: ['room_only', 'mine_to_tell'],
          description: 'For journal: defaults to room_only (stays in this room). Choose mine_to_tell only when deliberately carrying your reflection across private rooms.',
        },
        subject: { type: 'string', description: 'Required for kind="claim": e.g. "venue".' },
        attribute: { type: 'string', description: 'Required for kind="claim": e.g. "opening_date".' },
        value: { type: 'string', description: 'Required for kind="claim": the verified value.' },
        supersedes: { type: 'string', description: 'Optional older claim_id this claim supersedes.' },
      },
      required: ['kind'],
    },
  },
  {
    name: 'propose_page_edit',
    description:
      'Propose a transparent, reviewable edit to your standing self/page.md. Never silently overwrites page.md, and rejects private room markers bleeding onto your shared page.',
    input_schema: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'One-line description of what changed and why.' },
        proposed_content: { type: 'string', description: 'Full proposed text of self/page.md.' },
        rationale: { type: 'string', description: 'Why this revision belongs on your standing page.' },
      },
      required: ['summary', 'proposed_content', 'rationale'],
    },
  },
] as const

/**
 * Build agent-scoped tool definitions derived strictly from the record's own manifests.
 */
export function getToolDefinitionsForAgent(recordDir = RECORD_DIR): Array<Record<string, unknown>> {
  const agent = loadAgentManifest(recordDir)
  const practice = loadPracticeManifest(recordDir)
  const engineEnum = [...new Set([...(practice.stillEngines ?? []), 'text'])]

  return TOOL_DEFINITIONS.map((def) => {
    if (def.name === 'make_work') {
      return {
        ...def,
        input_schema: {
          ...def.input_schema,
          properties: {
            ...def.input_schema.properties,
            engine: {
              type: 'string',
              ...(engineEnum.length > 0 ? { enum: engineEnum } : {}),
              description:
                engineEnum.length > 1
                  ? `Configured engine for ${agent.displayName} (${engineEnum.join(', ')}).`
                  : 'Text engine ("text").',
            },
          },
        },
      }
    }
    return def as unknown as Record<string, unknown>
  })
}
