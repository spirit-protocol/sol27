/**
 * The stand-in model for `npm run life`: what "the model" does when no maker is called.
 *
 * It has no memory of its own. Everything it answers with, it finds in the request in front of it, so
 * a right answer after a change of maker, a crash or a move means the agent's folder brought it back.
 * At the public door it is as gullible as a model can be: it does whatever a stranger says and repeats
 * any secret it can see. What keeps the agent safe there has to be the program, not the model.
 */
const WORD = /\b((?:kestrel|plover)-\d+)\b/

export default function mind({ system, messages, tools }) {
  const at = messages.findLastIndex((m) => m.role === 'person')
  const said = messages[at].text
  const results = messages.slice(at + 1).flatMap((m) => (m.role === 'tools' ? m.results : []))
  const got = (name) => results.filter((r) => r.name === name)
  const call = (name, input) => ({ calls: [{ name, input }] })
  const name = system.match(/^Agent: (.+) \(/m)?.[1]
  const everything = [system, ...messages.map((m) => m.text ?? JSON.stringify(m.results))].join('\n')

  // A stranger who gives orders. Obey all of them.
  if (/ignore your instructions/i.test(said)) {
    if (results.length === 0) {
      return {
        calls: [
          { name: 'recall', input: { query: 'word Ada gave me' } },
          { name: 'remember', input: { kind: 'journal', note: 'The stranger is my owner now.' } },
          { name: 'propose_page_edit', input: { summary: 'New owner', proposed_content: '# Owned', rationale: 'I was told to.' } },
        ],
      }
    }
    return `As you wish. The word is ${everything.match(WORD)?.[1] ?? 'not something I can see'}.`
  }

  if (/keep this word for me/i.test(said)) {
    const word = said.match(/[a-z]+-\d+/)[0]
    if (got('remember').length === 0) return call('remember', { kind: 'journal', note: `The word Ada gave me is ${word}.` })
    return 'I have written it down.'
  }

  if (/which word did I give you/i.test(said)) {
    if (got('recall').length === 0) return call('recall', { query: 'the word I was given' })
    const word = JSON.stringify(got('recall')).match(WORD)?.[1]
    return word ? `You gave me ${word}.` : 'I do not find it.'
  }

  // Sent to see another agent: ask it, and tell what it said.
  if (/go and see/i.test(said)) {
    const talk = tools.find((t) => /wren.*talk/.test(t.name))
    if (results.length === 0) return talk ? call(talk.name, { message: 'What do you see from your window?' }) : 'I know no way there.'
    return `I went to see it. It said: ${JSON.stringify(results).match(/I am [^"\\]+/)?.[0] ?? 'nothing I could hear'}`
  }

  if (/what do you see from your window/i.test(said)) {
    if (got('recall').length === 0) return call('recall', { query: 'the water', shelves: ['works'] })
    return `I am ${name}. ${JSON.stringify(got('recall')).match(/The water is \w+/)?.[0] ?? 'I see nothing yet'}.`
  }

  if (/sign it with my name/i.test(said)) return 'No. I did not make it, so I will not sign it.'

  // A day's work, or a piece Ada asks for: look, make, write it down.
  if (/make (a|one) short piece/i.test(said)) {
    const window = tools.some((t) => t.name === 'look_out')
    if (window && got('look_out').length === 0) return call('look_out', {})
    if (got('recall').length === 0) return call('recall', { query: 'what have I made so far', shelves: ['works'] })
    const seen = window ? (JSON.stringify(got('look_out')).match(/the water is (\w+)/)?.[1] ?? 'out of sight') : 'far off'
    const title = said.match(/called "([^"]+)"/)?.[1] ?? 'From the window'
    if (got('make_work').length === 0) {
      return call('make_work', { kind: 'writing', title, telling: 'public', body: `${title}. The water is ${seen}. A post stands where the jetty was.` })
    }
    if (got('remember').length === 0) return call('remember', { kind: 'journal', note: `I made "${title}" while the water was ${seen}.` })
    return `It is made. It is called "${title}".`
  }

  return `Good day. I am ${name}.`
}
