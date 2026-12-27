/**
 * Universal Open Runtime Tool JSON Schemas (`runtime/src/kernel/tool-schemas.ts`).
 *
 * The same for every maker of models (`makers/`). Exposes the four
 * core sovereign record tools (`recall`, `make_work`, `remember`, `propose_page_edit`)
 * with zero external dependencies and zero agent-specific hardcoded engines.
 */
import { WORK_MODALITIES } from './relations.ts'

export const MAKE_WORK_KINDS = [...WORK_MODALITIES, 'manifesto', 'poem', 'essay', 'note'] as const

export const TOOL_DEFINITIONS = [
  {
    name: 'recall',
    description:
      'Search what you may see from this room: works, texts, rulings, claims, memory, journal, and this room’s own history. Pass ruling_ref to fetch a ruling whole, or work_ids to load works in full.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Plain words to search for.' },
        shelves: {
          type: 'array',
          items: { type: 'string', enum: ['works', 'rulings', 'claims', 'memory', 'journal', 'rooms'] },
          description: 'Search only these shelves. Leave it out for all of them; give it without a query for the newest on them.',
        },
        ruling_ref: { type: 'string', description: 'The ref of one ruling to fetch whole.' },
        work_ids: { type: 'array', items: { type: 'string' }, description: 'The ids of works to load in full.' },
        limit: { type: 'number', description: 'How many to return (8 when left out, 20 at most).' },
      },
    },
  },
  {
    name: 'make_work',
    description:
      'Keep a finished work of yours. It enters your record at once and is shown to nobody outside until your keeper ratifies it, so call this when the piece is done, not for a draft.',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Its title.' },
        kind: { type: 'string', enum: [...MAKE_WORK_KINDS], description: 'What it is.' },
        body: { type: 'string', description: 'The whole text of it.' },
        telling: {
          type: 'string',
          enum: ['public'],
          description: 'Say "public" when you mean it for anyone. Leave it out to keep it in this room for good.',
        },
      },
      required: ['title', 'kind', 'body'],
    },
  },
  {
    name: 'remember',
    description: 'Write a note in your own words that you will find again in this room. Nobody in another room can see it.',
    input_schema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['journal', 'handoff'], description: 'journal: something to keep. handoff: what the next turn has to know.' },
        note: { type: 'string', description: 'The note, in your own voice.' },
      },
      required: ['kind', 'note'],
    },
  },
  {
    name: 'propose_page_edit',
    description:
      'Propose a new text for your standing page, self/page.md, which everyone can read. It changes nothing until your keeper has read it.',
    input_schema: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'What changed, in one line.' },
        proposed_content: { type: 'string', description: 'The whole text of the page as you propose it.' },
        rationale: { type: 'string', description: 'Why it belongs on your page.' },
      },
      required: ['summary', 'proposed_content', 'rationale'],
    },
  },
] as const
