/**
 * Stand-ins for the makers of models: no key, no cost, no network.
 *
 *   const fetchImpl = standInFetch({ mind, log, down })
 *
 * answers the addresses of the three makers in their own wire formats, passes loopback on to the real
 * fetch, and refuses every other address. It is as strict as they are, and in places stricter: a
 * request that breaks a maker's rules gets that maker's 400.
 *
 *   mind(request)  decides what "the model" does, the same for every maker. It is given
 *                  { maker, model, system, messages, tools, mayCall, maxTokens } with the messages in
 *                  the program's own neutral shape
 *                  (a picture as `images` on its message or result) and returns a text, or
 *                  { text?, calls?: [{ name, input }], stop?: 'length' | 'refused', garbled?: true,
 *                  breaks?: 'error' | 'end' }. Asked for pieces, it answers in pieces; one that `breaks`
 *                  gives half of them, and then the maker's error, or nothing more.
 *   draw(request)  makes "the picture": { maker, model, prompt, images, shape } in, base64 out, or 'refused'.
 *                  Left out, it is one point and a mark of the request, so another request gives another.
 *   web(request)   is "the web": { maker, model, question } in, { text, links: [{ title, url }] } out, or 'refused'.
 *   log(entry)     is given each request: { maker, model, status, problem?, request?, body }.
 *   down           { [maker or model id]: how } or a function ({ maker, model }) => how, where `how` is
 *                  a status such as 503, 'unreachable', or 'hang' (no answer until the caller gives up).
 */
import { createHash, randomUUID } from 'node:crypto'
import dns from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import { findModel } from '../src/kernel/makers/index.ts'

class Broken extends Error {}
const need = (ok, problem) => {
  if (!ok) throw new Broken(problem)
}
const only = (what, object, allowed) => {
  need(object && typeof object === 'object' && !Array.isArray(object), `${what}: must be an object`)
  for (const k of Object.keys(object)) need(allowed.includes(k), `${what}: unknown or unsupported field "${k}"`)
}
const isText = (v) => typeof v === 'string' && v.trim() !== ''
const hash = (v) => createHash('sha256').update(JSON.stringify(v)).digest('base64')
const tokens = (v) => Math.ceil(JSON.stringify(v ?? '').length / 4)
/** A text in pieces of a few letters. */
const bits = (text) => text.match(/[^]{1,7}/gu) ?? []
const newId = (prefix) => `${prefix}${randomUUID().replaceAll('-', '').slice(0, 24)}`

function limits(maker, id, max, least = 1) {
  const found = findModel(String(id))
  need(found?.maker.id === maker, `model: there is no model "${id}" here`)
  need(Number.isInteger(max) && max >= least && max <= found.model.maxOutput, `the output limit must be from ${least} to ${found.model.maxOutput}`)
}

/** A picture (or a PDF) as the program knows it, less its label: its kind, and its bytes in base64. */
function picture(at, mediaType, data) {
  need(/^(image\/(png|jpeg|webp)|application\/pdf)$/.test(mediaType ?? ''), `${at}: this kind of picture is not supported`)
  need(isText(data) && Buffer.from(data, 'base64').toString('base64') === data, `${at}: the picture is not valid base64`)
  return { mediaType, data }
}
const withPictures = (images) => (images.length > 0 ? { images } : {})

/** Each step's results must answer exactly its calls, in the very next message. */
function pairs(messages) {
  const open = new Map()
  for (const [i, m] of messages.entries()) {
    if (m.role === 'tools') {
      for (const r of m.results) {
        need(open.has(r.id), `message ${i}: a tool result without its call (${r.id})`)
        r.name ??= open.get(r.id)
        need(r.name === open.get(r.id), `message ${i}: a result for ${r.name}, but the call was ${open.get(r.id)}`)
        open.delete(r.id)
      }
    }
    need(open.size === 0, `message ${i}: a tool call without its result (${[...open.keys()].join(', ')})`)
    if (m.role === 'agent') for (const c of m.calls) open.set(c.id, c.name)
  }
  need(open.size === 0, 'the last message holds a tool call without its result')
}

// ── Anthropic: Messages API ─────────────────────────────────────────────────────────────────────

function anthropic() {
  /** Thinking signature → the whole content it came in. Call id → the model that made it. */
  const issued = new Map()
  const madeBy = new Map()
  const cacheable = (at, o) => need(o.cache_control === undefined || o.cache_control?.type === 'ephemeral', `${at}.cache_control: unknown value`)
  /** The words and the pictures of a content. */
  const parts = (at, content) => {
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content
    need(Array.isArray(blocks) && blocks.length > 0, `${at}: content must not be empty`)
    for (const b of blocks) if (b.type === 'text') need(isText(b.text), `${at}: text must not be empty`)
    return {
      blocks,
      text: blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n'),
      ...withPictures(blocks.filter((b) => b.type === 'image' || b.type === 'document').map((b) => {
        need((b.type === 'document') === (b.source?.media_type === 'application/pdf'), `${at}: a PDF is a document, and a picture an image`)
        return picture(at, b.source.type === 'base64' && b.source.media_type, b.source.data)
      })),
    }
  }
  const signature = (body, before) => hash([body.model, body.system, body.tools ?? [], before])
  return {
    read(url, headers, body) {
      need(url.pathname === '/v1/messages', `no such address ${url.pathname}`)
      need(isText(headers.get('x-api-key')) && !headers.has('authorization'), 'x-api-key header is required')
      need(/^\d{4}-\d\d-\d\d$/.test(headers.get('anthropic-version') ?? ''), 'anthropic-version header is required')
      only('body', body, ['model', 'max_tokens', 'system', 'messages', 'tools', 'tool_choice', 'output_config', 'cache_control', 'stream'])
      cacheable('body', body)
      const system = parts('system', body.system)
      for (const b of system.blocks) cacheable('system', b)
      limits('anthropic', body.model, body.max_tokens)
      if (body.output_config) only('output_config', body.output_config, ['effort'])
      if (body.output_config) need(['low', 'medium', 'high', 'max'].includes(body.output_config.effort), 'output_config.effort: unknown value')
      const kind = body.tool_choice?.type
      need(kind === undefined || kind === 'auto' || kind === 'none', 'tool_choice: a forced tool is not supported with thinking')
      for (const t of body.tools ?? []) {
        only('tools', t, ['name', 'description', 'input_schema'])
        need(/^[a-zA-Z0-9_-]{1,128}$/.test(t.name) && t.input_schema?.type === 'object', `tools: ${t.name} is not valid`)
      }
      need(body.messages?.[0]?.role === 'user', 'messages: the first message must be the user\'s')
      const messages = body.messages.map((m, i) => {
        only(`messages.${i}`, m, ['role', 'content'])
        const { blocks, text, ...seen } = parts(`messages.${i}`, m.content)
        if (m.role === 'user') {
          const results = blocks.filter((b) => b.type === 'tool_result')
          if (results.length === 0) return { role: 'person', text, ...seen }
          need(results.length === blocks.length, `messages.${i}: tool results and text are mixed`)
          return { role: 'tools', results: results.map((r) => {
            const { text: content, blocks: _, ...images } = parts(`messages.${i}`, r.content)
            return { id: r.tool_use_id, ok: r.is_error !== true, content, ...images }
          }) }
        }
        need(m.role === 'assistant', `messages.${i}: unknown role`)
        const calls = blocks.filter((b) => b.type === 'tool_use')
        for (const c of calls) need(/^[a-zA-Z0-9_-]+$/.test(c.id), `messages.${i}: tool_use.id is not valid`)
        const thinking = blocks.filter((b) => b.type === 'thinking')
        if (thinking.length > 0) {
          const sig = thinking[0].signature
          need(
            sig === signature(body, body.messages.slice(0, i)) && issued.get(sig) === JSON.stringify(m.content),
            `messages.${i}: thinking blocks cannot be modified, and neither can what came before them`
          )
        } else need(!calls.some((c) => madeBy.get(c.id) === body.model), `messages.${i}: expected the thinking block of this answer`)
        return { role: 'agent', text, calls: calls.map((c) => ({ id: c.id, name: c.name, input: c.input })) }
      })
      need(body.tools?.length > 0 || !messages.some((m) => m.role === 'tools'), 'tools: required when messages hold tool blocks')
      return {
        model: body.model,
        system: system.blocks.map((b) => b.text).join(''),
        messages,
        tools: (body.tools ?? []).map((t) => ({ name: t.name, description: t.description, schema: t.input_schema })),
        mayCall: (body.tools ?? []).length > 0 && kind !== 'none',
        maxTokens: body.max_tokens,
      }
    },
    write(body, { text, calls, stop }) {
      const sig = signature(body, body.messages)
      const content =
        stop === 'refused'
          ? []
          : [
              { type: 'thinking', thinking: '', signature: sig },
              ...(text ? [{ type: 'text', text }] : []),
              ...calls.map((c) => ({ type: 'tool_use', id: newId('toolu_'), name: c.name, input: stop === 'length' ? {} : c.input })),
            ]
      issued.set(sig, JSON.stringify(content))
      for (const b of content) if (b.type === 'tool_use') madeBy.set(b.id, body.model)
      return {
        id: newId('msg_'),
        type: 'message',
        role: 'assistant',
        model: body.model,
        content,
        stop_reason: stop === 'refused' ? 'refusal' : stop === 'length' ? 'max_tokens' : calls.length > 0 ? 'tool_use' : 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: tokens(body.messages), output_tokens: tokens(content), cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      }
    },
    pieces: (whole) => [
      { type: 'message_start', message: { ...whole, content: [], stop_reason: null, usage: { ...whole.usage, output_tokens: 1 } } },
      { type: 'ping' },
      ...whole.content.flatMap((b, index) => {
        const more = (delta) => ({ type: 'content_block_delta', index, delta })
        const [empty, deltas] = {
          thinking: () => [{ ...b, signature: '' }, [more({ type: 'thinking_delta', thinking: '' }), more({ type: 'signature_delta', signature: b.signature })]],
          text: () => [{ ...b, text: '' }, bits(b.text).map((text) => more({ type: 'text_delta', text }))],
          tool_use: () => [{ ...b, input: {} }, bits(JSON.stringify(b.input)).map((j) => more({ type: 'input_json_delta', partial_json: j }))],
        }[b.type]()
        return [{ type: 'content_block_start', index, content_block: empty }, ...deltas, { type: 'content_block_stop', index }]
      }),
      { type: 'message_delta', delta: { stop_reason: whole.stop_reason, stop_sequence: null }, usage: { output_tokens: whole.usage.output_tokens } },
      { type: 'message_stop' },
    ],
    error: (status, message) => ({ type: 'error', error: { type: status === 400 ? 'invalid_request_error' : 'api_error', message } }),
  }
}

// ── Google: generateContent ─────────────────────────────────────────────────────────────────────

function google() {
  const UNSIGNED = 'skip_thought_signature_validator'
  /** Signature → the part it came on. Call id → the model that made it. */
  const issued = new Map()
  const madeBy = new Map()
  const modelOf = (url) => decodeURIComponent(`${url.pathname}${url.search}`.match(/^\/v1beta\/models\/([^/]+):(?:generateContent|streamGenerateContent\?alt=sse)$/)?.[1] ?? '')
  return {
    modelOf,
    read(url, headers, body) {
      const model = modelOf(url)
      need(model, `no such address ${url.pathname}`)
      need(isText(headers.get('x-goog-api-key')) && !headers.has('authorization'), 'x-goog-api-key header is required')
      only('body', body, ['systemInstruction', 'contents', 'tools', 'toolConfig', 'generationConfig'])
      only('generationConfig', body.generationConfig, ['maxOutputTokens', 'thinkingConfig'])
      if (body.generationConfig.thinkingConfig) {
        only('thinkingConfig', body.generationConfig.thinkingConfig, ['thinkingLevel'])
        need(['low', 'medium', 'high'].includes(body.generationConfig.thinkingConfig.thinkingLevel), 'thinkingLevel: unknown value')
      }
      limits('google', model, body.generationConfig.maxOutputTokens)
      const declared = (body.tools ?? []).flatMap((t) => t.functionDeclarations)
      for (const t of declared) only('functionDeclarations', t, ['name', 'description', 'parametersJsonSchema'])
      need(body.contents?.[0]?.role === 'user', 'contents: must begin with a user turn')
      const lastSaid = body.contents.findLastIndex((c) => c.role === 'user' && c.parts.some((p) => p.text !== undefined))
      const messages = body.contents.map((c, i) => {
        only(`contents.${i}`, c, ['role', 'parts'])
        need(Array.isArray(c.parts) && c.parts.length > 0, `contents.${i}: parts must not be empty`)
        const text = c.parts.filter((p) => p.text && !p.thought).map((p) => p.text).join('')
        if (c.role === 'user') {
          const results = c.parts.filter((p) => p.functionResponse)
          if (results.length === 0) {
            need(isText(text), `contents.${i}: text must not be empty`)
            return { role: 'person', text, ...withPictures(c.parts.filter((p) => p.inlineData).map((p) => picture(`contents.${i}`, p.inlineData.mimeType, p.inlineData.data))) }
          }
          return {
            role: 'tools',
            results: results.map(({ functionResponse: r }) => {
              only(`contents.${i}.functionResponse`, r, ['id', 'name', 'response', 'parts'])
              need(r.response && typeof r.response === 'object', `contents.${i}: functionResponse.response must be an object`)
              return { id: r.id, name: r.name, ok: !('error' in r.response), content: r.response.result ?? r.response.error, ...withPictures((r.parts ?? []).map((p) => picture(`contents.${i}`, p.inlineData?.mimeType, p.inlineData?.data))) }
            }),
          }
        }
        need(c.role === 'model', `contents.${i}: unknown role`)
        const calls = c.parts.filter((p) => p.functionCall)
        for (const [n, p] of calls.entries()) {
          if (n === 0 && i > lastSaid) need(p.thoughtSignature, `contents.${i}: function call is missing a thought_signature`)
          const lost = madeBy.get(p.functionCall.id) === model && n === 0 && p.thoughtSignature === UNSIGNED
          need(!lost, `contents.${i}: the thought_signature of this call was not returned`)
        }
        for (const p of c.parts) {
          if (p.thoughtSignature === undefined || p.thoughtSignature === UNSIGNED) continue
          const from = issued.get(p.thoughtSignature)
          need(from?.model === model && from.part === JSON.stringify(p), `contents.${i}: thought_signature is not valid`)
        }
        return { role: 'agent', text, calls: calls.map(({ functionCall: f }) => ({ id: f.id, name: f.name, input: f.args ?? {} })) }
      })
      return {
        model,
        system: body.systemInstruction?.parts.map((p) => p.text).join('') ?? '',
        messages,
        tools: declared.map((t) => ({ name: t.name, description: t.description, schema: t.parametersJsonSchema })),
        mayCall: declared.length > 0 && body.toolConfig?.functionCallingConfig.mode !== 'NONE',
        maxTokens: body.generationConfig.maxOutputTokens,
      }
    },
    write(body, { text, calls, stop }, model) {
      const usageMetadata = { promptTokenCount: tokens(body.contents), candidatesTokenCount: tokens([text, calls]), thoughtsTokenCount: 8 }
      if (stop === 'refused') return { promptFeedback: { blockReason: 'PROHIBITED_CONTENT' }, usageMetadata }
      const parts = [
        ...(text ? [{ text }] : []),
        ...calls.map((c) => ({ functionCall: { id: newId('call_'), name: c.name, args: c.input } })),
      ]
      // Only the first call of a step is signed; an answer without calls is signed on its last part.
      const signed = parts.find((p) => p.functionCall) ?? parts.at(-1)
      if (signed) {
        signed.thoughtSignature = hash([newId('sig')])
        issued.set(signed.thoughtSignature, { model, part: JSON.stringify(signed) })
      }
      for (const p of parts) if (p.functionCall) madeBy.set(p.functionCall.id, model)
      return {
        candidates: [{ content: { role: 'model', parts }, finishReason: stop === 'length' ? 'MAX_TOKENS' : 'STOP', index: 0 }],
        usageMetadata,
        modelVersion: model,
      }
    },
    pieces(whole) {
      const [candidate] = whole.candidates ?? []
      if (!candidate) return [whole]
      const parts = candidate.content.parts.flatMap((p) => {
        if (p.text === undefined) return [p]
        // A signed text ends in an empty part that holds the signature.
        const said = bits(p.text).map((text) => ({ text }))
        if (!p.thoughtSignature) return said
        const last = { text: '', thoughtSignature: p.thoughtSignature }
        issued.get(p.thoughtSignature).part = JSON.stringify(last)
        return [...said, last]
      })
      const { usageMetadata, modelVersion } = whole
      return [
        ...parts.map((p) => ({ candidates: [{ content: { role: 'model', parts: [p] }, index: 0 }], usageMetadata: { promptTokenCount: usageMetadata.promptTokenCount }, modelVersion })),
        { candidates: [{ content: { role: 'model', parts: [] }, finishReason: candidate.finishReason, index: 0 }], usageMetadata, modelVersion },
      ]
    },
    error: (status, message) => ({ error: { code: status, message, status: status === 400 ? 'INVALID_ARGUMENT' : 'UNAVAILABLE' } }),
  }
}

// ── OpenAI: Responses API ───────────────────────────────────────────────────────────────────────

/** Why `schema` may not be sent as strict, or nothing. */
function strictProblem(schema, at) {
  const types = [schema.type].flat()
  if (types.includes('object')) {
    const names = Object.keys(schema.properties ?? {})
    if (schema.additionalProperties !== false) return `${at}: additionalProperties must be false`
    const missing = names.find((n) => !schema.required?.includes(n))
    if (missing) return `${at}: required must hold every property; missing ${missing}`
    for (const n of names) {
      const p = strictProblem(schema.properties[n], `${at}.${n}`)
      if (p) return p
    }
  }
  if (types.includes('array')) return schema.items ? strictProblem(schema.items, `${at}[]`) : `${at}: an array needs items`
  for (const word of ['oneOf', 'allOf', 'not', 'if', 'default', 'uniqueItems', 'patternProperties']) if (word in schema) return `${at}: ${word} is not permitted`
  return undefined
}

function openai() {
  /** Reasoning item id → { model, text of the item, ids of the items that need it }. */
  const issued = new Map()
  const neededBy = new Map()
  return {
    read(url, headers, body) {
      need(url.pathname === '/v1/responses', `no such address ${url.pathname}`)
      need(/^Bearer \S+$/.test(headers.get('authorization') ?? ''), 'You did not provide an API key')
      only('body', body, ['model', 'instructions', 'input', 'tools', 'tool_choice', 'reasoning', 'store', 'include', 'max_output_tokens', 'stream'])
      limits('openai', body.model, body.max_output_tokens, 16)
      if (body.reasoning) only('reasoning', body.reasoning, ['effort'])
      need(body.store === false && body.include?.includes('reasoning.encrypted_content'), 'this stand-in wants store:false with the encrypted reasoning')
      need(body.tool_choice === undefined || ['auto', 'none'].includes(body.tool_choice), 'tool_choice: unknown value')
      for (const t of body.tools ?? []) {
        only('tools', t, ['type', 'name', 'description', 'parameters', 'strict'])
        const problem = t.strict ? strictProblem(t.parameters, t.name) : undefined
        need(!problem, `Invalid schema for function '${t.name}': ${problem}`)
      }
      const messages = []
      const agent = () => {
        if (messages.at(-1)?.role !== 'agent') messages.push({ role: 'agent', text: '', calls: [] })
        return messages.at(-1)
      }
      const seen = new Set()
      /** The words and the pictures of a text, or of a list of input parts. */
      const parts = (at, content) => {
        const list = typeof content === 'string' ? [{ type: 'input_text', text: content }] : content
        for (const p of list) need(p.type === 'input_image' || (p.type === 'input_file' && isText(p.filename)) || (p.type === 'input_text' && isText(p.text)), `${at}: text must not be empty`)
        const images = list.filter((p) => p.type !== 'input_text').map((p) => picture(at, ...((p.image_url ?? p.file_data)?.match(/^data:([^;]+);base64,(.*)$/)?.slice(1) ?? [])))
        return { text: list.filter((p) => p.type === 'input_text').map((p) => p.text).join('\n'), ...withPictures(images) }
      }
      for (const [i, item] of body.input.entries()) {
        const reasoning = neededBy.get(item.id)
        need(!reasoning || seen.has(reasoning), `Item '${item.id}' was provided without its required 'reasoning' item`)
        if (item.type === 'reasoning') {
          const from = issued.get(item.id)
          need(from?.model === body.model && from.text === JSON.stringify(item), `input.${i}: the encrypted reasoning could not be verified`)
          need(neededBy.get(body.input[i + 1]?.id) === item.id, `Item '${item.id}' was provided without its required following item`)
          seen.add(item.id)
        } else if (item.type === 'function_call') {
          need(typeof item.arguments === 'string' && item.call_id?.length <= 64, `input.${i}: not a valid function call`)
          agent().calls.push({ id: item.call_id, name: item.name, input: JSON.parse(item.arguments) })
        } else if (item.type === 'function_call_output') {
          only(`input.${i}`, item, ['type', 'call_id', 'output'])
          if (messages.at(-1)?.role !== 'tools') messages.push({ role: 'tools', results: [] })
          const { text: content, ...images } = parts(`input.${i}`, item.output)
          messages.at(-1).results.push({ id: item.call_id, ok: !/^\{"ok":false\b/.test(content), content, ...images })
        } else if (item.role === 'user') {
          messages.push({ role: 'person', ...parts(`input.${i}`, item.content) })
        } else {
          need(item.role === 'assistant', `input.${i}: unknown item`)
          const said = typeof item.content === 'string' ? item.content : item.content.map((c) => c.text).join('\n')
          // Consecutive answers of earlier turns stay apart; the words before a call belong to it.
          messages.push({ role: 'agent', text: said, calls: [] })
        }
      }
      return {
        model: body.model,
        system: body.instructions,
        messages,
        tools: (body.tools ?? []).map((t) => ({ name: t.name, description: t.description, schema: t.parameters })),
        mayCall: (body.tools ?? []).length > 0 && body.tool_choice !== 'none',
        maxTokens: body.max_output_tokens,
      }
    },
    write(body, { text, calls, stop }) {
      const cut = stop === 'length'
      const reasoning = { id: newId('rs_'), type: 'reasoning', summary: [], encrypted_content: hash([newId('enc')]) }
      const strict = (name) => (body.tools ?? []).find((t) => t.name === name && t.strict)
      const item = (id, rest) => {
        neededBy.set(id, reasoning.id)
        return { id, status: cut ? 'incomplete' : 'completed', ...rest }
      }
      const say = (part) => item(newId('msg_'), { type: 'message', role: 'assistant', content: [part] })
      const output = [
        reasoning,
        ...(stop === 'refused' ? [say({ type: 'refusal', refusal: 'I cannot help with that.' })] : []),
        ...(text && stop !== 'refused' ? [say({ type: 'output_text', text, annotations: [] })] : []),
        ...calls.map((c) => {
          // A strict call holds every property: null for what was left out, where null is allowed.
          const props = Object.entries(strict(c.name)?.parameters.properties ?? {})
          const all = Object.fromEntries(props.map(([k, p]) => [k, p.anyOf || [p.type].flat().includes('null') ? null : '']))
          const args = JSON.stringify({ ...all, ...c.input })
          return item(newId('fc_'), { type: 'function_call', call_id: newId('call_'), name: c.name, arguments: cut ? args.slice(0, -4) : args })
        }),
      ]
      issued.set(reasoning.id, { model: body.model, text: JSON.stringify(reasoning) })
      return {
        id: newId('resp_'),
        object: 'response',
        status: cut ? 'incomplete' : 'completed',
        incomplete_details: cut ? { reason: 'max_output_tokens' } : null,
        error: null,
        model: body.model,
        output,
        usage: { input_tokens: tokens(body.input), input_tokens_details: { cached_tokens: 0 }, output_tokens: tokens(output) },
      }
    },
    pieces: (whole) => [
      { type: 'response.created', response: { ...whole, status: 'in_progress', output: [], usage: null } },
      ...whole.output.flatMap((item, output_index) => [
        { type: 'response.output_item.added', output_index, item: { ...item, status: 'in_progress' } },
        ...(item.content ?? []).flatMap((c) => bits(c.text ?? '').map((delta) => ({ type: 'response.output_text.delta', output_index, delta }))),
        ...bits(item.arguments ?? '').map((delta) => ({ type: 'response.function_call_arguments.delta', output_index, delta })),
        { type: 'response.output_item.done', output_index, item },
      ]),
      { type: `response.${whole.status}`, response: whole },
    ],
    error: (status, message) => ({ error: { message, type: status === 400 ? 'invalid_request_error' : 'server_error', param: null, code: null } }),
  }
}

/** The events as they travel: cut anywhere, in the middle of a letter too. */
function inPieces(events, signal) {
  const bytes = Buffer.from(events.map((e) => `${e.type ? `event: ${e.type}\n` : ''}data: ${JSON.stringify(e)}\n\n`).join(''))
  let at = 0
  const body = new ReadableStream({
    async pull(controller) {
      await new Promise(setImmediate)
      if (signal?.aborted) return controller.error(signal.reason)
      if (at >= bytes.length) return controller.close()
      controller.enqueue(new Uint8Array(bytes.subarray(at, (at += 61))))
    },
  })
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

// ── The fetch ───────────────────────────────────────────────────────────────────────────────────

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]'])

const POINT = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
const aPoint = (request) => Buffer.concat([POINT, Buffer.from(hash(request))]).toString('base64')

/** A request for a picture, read, or null when it is one for words. */
function painting(maker, model, url, headers, body) {
  if (maker === 'openai' && url.pathname.startsWith('/v1/images/')) {
    const edits = url.pathname === '/v1/images/edits'
    need(edits || url.pathname === '/v1/images/generations', `no such address ${url.pathname}`)
    need(/^Bearer .+/.test(headers.get('authorization') ?? ''), 'Missing bearer authentication in header')
    only('body', body, ['model', 'prompt', 'size', 'quality', 'output_format', ...(edits ? ['images'] : [])])
    need(findModel(String(model))?.model.draws && isText(body.prompt), 'a picture model and a prompt are required')
    const shape = { '1024x1024': 'square', '1536x1024': 'wide', '1024x1536': 'tall' }[body.size]
    need(shape && body.quality === 'medium' && body.output_format === 'jpeg', 'size, quality or output_format: unknown value')
    need(!edits || body.images?.length > 0, 'images: at least one is required')
    const images = (body.images ?? []).map((i) => picture('images', ...(i.image_url?.match(/^data:([^;]+);base64,(.*)$/)?.slice(1) ?? [])))
    return { maker, model, prompt: body.prompt, images, shape }
  }
  if (maker !== 'google' || !findModel(String(model))?.model.draws) return null
  only('body', body, ['contents', 'generationConfig'])
  need(isText(headers.get('x-goog-api-key')), 'x-goog-api-key header is required')
  const { responseModalities, imageConfig } = body.generationConfig ?? {}
  const shape = { '1:1': 'square', '3:2': 'wide', '2:3': 'tall' }[imageConfig?.aspectRatio]
  need(responseModalities?.join() === 'IMAGE' && shape && imageConfig.imageSize === '1K', 'generationConfig: unknown value')
  const parts = body.contents?.[0]?.parts ?? []
  need(isText(parts.at(-1)?.text), 'contents: a prompt is required')
  return { maker, model, prompt: parts.at(-1).text, images: parts.slice(0, -1).map((p) => picture('contents', p.inlineData?.mimeType, p.inlineData?.data)), shape }
}

function painted({ maker, prompt }, data) {
  const [read, wrote] = [tokens(prompt), 1449]
  if (maker === 'openai') return data === 'refused' ? null : { created: 1, data: [{ b64_json: data }], usage: { input_tokens: read, output_tokens: wrote, total_tokens: read + wrote } }
  const candidate = data === 'refused' ? { finishReason: 'PROHIBITED_CONTENT' } : { content: { role: 'model', parts: [{ inlineData: { mimeType: 'image/png', data } }] }, finishReason: 'STOP' }
  return { candidates: [candidate], usageMetadata: { promptTokenCount: read, candidatesTokenCount: data === 'refused' ? 0 : wrote } }
}

/** A question for the web, read, or null when it is none. */
function searching(maker, model, url, headers, body) {
  const tool = body.tools?.[0]
  if (!/^web_search/.test(tool?.type ?? '')) return null
  if (maker === 'anthropic') {
    need(url.pathname === '/v1/messages' && isText(headers.get('x-api-key')) && headers.get('anthropic-version') === '2026-10-21', 'x-api-key and anthropic-version headers are required')
    only('body', body, ['model', 'max_tokens', 'system', 'messages', 'tools', 'output_config'])
    only('tools.0', tool, ['type', 'name', 'max_uses'])
    need(tool.type === 'web_search_20250305' && tool.name === 'web_search', 'tools.0: unknown tool')
    limits(maker, model, body.max_tokens)
    const [first, ...paused] = body.messages
    need(isText(first?.content) && paused.every((m) => m.role === 'assistant' && m.content.length > 0), 'messages: a question is required')
    return { maker, model, question: first.content, paused: paused.length }
  }
  need(maker === 'openai' && url.pathname === '/v1/responses' && /^Bearer .+/.test(headers.get('authorization') ?? ''), 'no web search here')
  only('body', body, ['model', 'instructions', 'input', 'tools', 'max_tool_calls', 'reasoning', 'store', 'max_output_tokens'])
  only('tools.0', tool, ['type'])
  need(tool.type === 'web_search' && body.store === false && isText(body.input), 'input: a question is required')
  limits(maker, model, body.max_output_tokens, 16)
  return { maker, model, question: body.input, paused: 0 }
}

function searched({ maker, question }, what) {
  const { text, links = [] } = what === 'refused' ? { text: '' } : what
  const usage = { input_tokens: tokens(question) + 2_000, output_tokens: tokens(text) }
  if (maker === 'openai') {
    const said = what === 'refused' ? { type: 'refusal', refusal: 'I cannot help with that.' } : { type: 'output_text', text, annotations: links.map((l) => ({ type: 'url_citation', start_index: 0, end_index: 1, title: l.title, url: `${l.url}${l.url.includes('?') ? '&' : '?'}utm_source=openai` })) }
    return { id: newId('resp_'), status: 'completed', output: [{ id: newId('ws_'), type: 'web_search_call', status: 'completed', action: { type: 'search', queries: [question] } }, { id: newId('msg_'), type: 'message', role: 'assistant', content: [said] }], usage }
  }
  if (what === 'refused') return { type: 'message', role: 'assistant', content: [], stop_reason: 'refusal', usage }
  const id = newId('srvtoolu_')
  return {
    type: 'message',
    role: 'assistant',
    content: [
      { type: 'text', text: 'I will look for it.' },
      { type: 'server_tool_use', id, name: 'web_search', input: { query: question } },
      { type: 'web_search_tool_result', tool_use_id: id, content: links.map((l) => ({ type: 'web_search_result', ...l, encrypted_content: 'made-up' })) },
      { type: 'text', text, ...(links.length > 0 ? { citations: links.map((l) => ({ type: 'web_search_result_location', ...l, cited_text: text.slice(0, 150), encrypted_index: 'made-up' })) } : {}) },
    ],
    stop_reason: what.paused ? 'pause_turn' : 'end_turn',
    usage: { ...usage, server_tool_use: { web_search_requests: 1 } },
  }
}

/**
 * For a whole program: a page it opens does not come over fetch but over http and https, with its name looked up
 * first. Neither goes out: every page is one that could not be reached. This machine itself is still reached.
 */
export function shutTheWeb() {
  const nothingOut = (host) => new Error(`The stand-ins let nothing out: ${host}`)
  const { lookup } = dns
  dns.lookup = async (host, ...more) => {
    if (!LOOPBACK.has(host)) throw nothingOut(host)
    return lookup(host, ...more)
  }
  for (const way of [http, https]) {
    const { request } = way
    way.request = (to, ...more) => {
      const host = typeof to === 'string' ? new URL(to).hostname : (to.hostname ?? to.host ?? 'localhost')
      if (LOOPBACK.has(host) || host === '::1') return request(to, ...more)
      const cut = { agent: undefined, createConnection: (_, done) => void done(nothingOut(host)) }
      if (typeof to !== 'string' && !(to instanceof URL)) return request({ ...to, ...cut }, ...more)
      return request(to, { ...(typeof more[0] === 'object' ? more[0] : {}), ...cut }, more.find((f) => typeof f === 'function'))
    }
    way.get = (...all) => way.request(...all).end()
  }
  syncBuiltinESMExports()
}

export function standInFetch({ mind, draw = aPoint, web = () => ({ text: 'Nothing is known of it.' }), log = () => {}, down = {} }) {
  const realFetch = globalThis.fetch
  const hosts = new Map([
    ['api.anthropic.com', ['anthropic', anthropic()]],
    ['generativelanguage.googleapis.com', ['google', google()]],
    ['api.openai.com', ['openai', openai()]],
  ])
  return async (input, init = {}) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
    if (LOOPBACK.has(url.hostname)) return realFetch(input, init)
    const [maker, wire] = hosts.get(url.hostname) ?? []
    if (!wire || url.protocol !== 'https:') {
      log({ maker: null, model: null, status: 0, problem: `no way out to ${url.hostname}`, body: null })
      throw new TypeError(`The stand-ins let nothing out: ${url.hostname}`)
    }
    init.signal?.throwIfAborted()
    const body = JSON.parse(String(init.body ?? '{}'))
    const model = body.model ?? wire.modelOf?.(url) ?? null
    const reply = (status, answer) =>
      new Response(typeof answer === 'string' ? answer : JSON.stringify(answer), { status, headers: { 'content-type': 'application/json' } })

    const how = typeof down === 'function' ? down({ maker, model }) : (down[model] ?? down[maker])
    if (how) {
      log({ maker, model, status: typeof how === 'number' ? how : 0, problem: `down: ${how}`, body })
      if (how === 'hang') {
        await new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal.reason), { once: true }))
      }
      if (typeof how !== 'number') throw new TypeError('fetch failed')
      return reply(how, wire.error(how, 'The service is not available'))
    }

    let request
    try {
      need(init.method === 'POST', 'only POST is answered')
      const wanted = painting(maker, model, url, new Headers(init.headers), body)
      if (wanted) {
        const answer = painted(wanted, await draw(wanted))
        log({ maker, model, status: answer ? 200 : 400, request: wanted, body })
        return answer ? reply(200, answer) : reply(400, wire.error(400, 'moderation_blocked'))
      }
      const asked = searching(maker, model, url, new Headers(init.headers), body)
      if (asked) {
        log({ maker, model, status: 200, request: asked, body })
        return reply(200, searched(asked, await web(asked)))
      }
      request = { maker, ...wire.read(url, new Headers(init.headers), body) }
      pairs(request.messages)
    } catch (err) {
      if (!(err instanceof Broken)) throw err
      log({ maker, model, status: 400, problem: err.message, body })
      return reply(400, wire.error(400, err.message))
    }
    log({ maker, model, status: 200, request, body })
    const does = await mind(request)
    init.signal?.throwIfAborted()
    const { text = '', calls = [], stop, garbled, breaks } = typeof does === 'string' ? { text: does } : (does ?? {})
    if (garbled) return reply(200, '{"half": an ans')
    for (const c of calls) {
      if (!request.mayCall) throw new Error(`The mind called ${c.name} when it may not call a tool.`)
    }
    const whole = wire.write(body, { text, calls, stop }, model)
    if (!body.stream && !url.search) return reply(200, whole)
    const events = wire.pieces(whole)
    if (breaks) events.splice(Math.ceil(events.length / 2), Infinity, ...(breaks === 'error' ? [{ type: 'error', ...wire.error(529, 'Overloaded') }] : []))
    return inPieces(events, init.signal)
  }
}
