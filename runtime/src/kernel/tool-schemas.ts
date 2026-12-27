/**
 * Universal Open Runtime Tool JSON Schemas (`runtime/src/kernel/tool-schemas.ts`).
 *
 * The same for every maker of models (`makers/`). Exposes the core sovereign record tools (`recall`,
 * `make_work`, `remember`, `propose_page_edit`, `write_skill`, `read_skill`)
 * with zero external dependencies and zero agent-specific hardcoded engines.
 */
import { WORK_MODALITIES } from './relations.ts'

export const MAKE_WORK_KINDS = [...WORK_MODALITIES, 'manifesto', 'poem', 'essay', 'note'] as const

export const TOOL_DEFINITIONS = [
  {
    name: 'recall',
    description:
      'Search what you may see from this room: works, texts, rulings, claims, memory, journal, and this room’s own history. Pass ruling_ref to fetch a ruling whole, or ids to read what you found whole, works with their pictures if you may see any. A hit with "clipped" is only the part where your words were found.',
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
        ids: { type: 'array', items: { type: 'string' }, description: 'The ids of works, drafts, pages, notes or anything else recall found, to read whole.' },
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
        picture: { type: 'string', description: 'For a picture made or shown in this room: its file name. The body then says what it shows.' },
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
    name: 'keep_draft',
    description:
      'Keep a piece you are still working on, for this room alone. The same title takes the place of the draft before it. recall brings it back whole by its id. When the piece is done, keep it with make_work.',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Its title.' },
        body: { type: 'string', description: 'The whole text as it stands now.' },
      },
      required: ['title', 'body'],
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
  {
    name: 'put_away_letter',
    description:
      'You wake with a letter that those who raise you wrote you at the start. This puts it away, if you no longer want to wake with it. The letter stays in your record and can be looked up in your studio.',
    input_schema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'write_skill',
    description:
      'Write down a way of doing something that you want to do the same way again. It is listed in this room from your next turn. The name of one you wrote before replaces that one whole.',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Lower-case words with hyphens, such as letter-to-the-harbour.' },
        description: { type: 'string', description: 'One or two sentences: what it does, and when to use it. This is all you see of it until you read it.' },
        text: { type: 'string', description: 'The steps, in your own words, in Markdown.' },
      },
      required: ['name', 'description', 'text'],
    },
  },
  {
    name: 'read_skill',
    description: 'Read one of the skills listed for this room whole, or a text that lies beside it.',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The name of the skill. Leave it out for the list of all of them.' },
        file: { type: 'string', description: 'A file the skill names, such as references/guide.md. Leave it out for the skill itself.' },
      },
    },
  },
  {
    name: 'make_picture',
    description:
      'Have a picture made from your words, and see it. To change one, give its file in `from` and say what is to be different and what stays. It is kept in this room, and becomes a work of yours only with make_work. Each one costs money.',
    input_schema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'What it shows and how: subject, light, medium, framing.' },
        from: { type: 'array', items: { type: 'string' }, description: 'File names of pictures in this room to begin from, 4 at most.' },
        shape: { type: 'string', enum: ['square', 'wide', 'tall'], description: 'Square when left out.' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'search_web',
    description:
      'Ask the web one question. You get an answer in words and the addresses it was found at. When you use it, give the address of what you used. The question goes to a search engine: leave out what was said to you in confidence.',
    input_schema: {
      type: 'object',
      properties: { question: { type: 'string', description: 'One whole question, with the names and dates that matter.' } },
      required: ['question'],
    },
  },
  {
    name: 'open_page',
    description: 'Read a page, a paper or a picture on the web: at an address somebody gave you here, one that search_web brought, or one on a page you opened in this turn.',
    input_schema: {
      type: 'object',
      properties: {
        address: { type: 'string' },
        part: { type: 'integer', description: 'For a long page: which part. 1 when left out.' },
      },
      required: ['address'],
    },
  },
  {
    name: 'look_at',
    description: 'Look again at a picture or a paper that was shown to you or made in this room.',
    input_schema: {
      type: 'object',
      properties: { file: { type: 'string', description: 'Its file name, as it stands beside the message it came with.' } },
      required: ['file'],
    },
  },
] as const
