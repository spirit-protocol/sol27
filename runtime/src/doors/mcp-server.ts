#!/usr/bin/env node
/**
 * Local Unauthenticated Stdio MCP Server (`runtime/src/doors/mcp-server.ts`, `npm run mcp:runtime`).
 *
 * Security model: runs over local stdio with NO authentication. The caller chooses the `room`
 * parameter on each tool call (`recall`, `remember`, `status`, `passport`): passing a private
 * room such as `room=studio` reads private studio memory and writes notes even during gestation,
 * while public rooms (`stranger`, `chamber`) and `passport` still refuse while in sheltered
 * gestation. Do not expose this stdio server to untrusted remote callers.
 */
import path from 'node:path'
import readline from 'node:readline'
import { typedPath } from '../../../record/typed-path.mjs'
import { isMainModule, RECORD_DIR, type RoomId } from '../kernel/config.ts'
import { isShelteredGestation, SHELTERED_GESTATION_ERROR } from '../kernel/gestation.ts'
import { HouseError, startSettings } from '../kernel/house.ts'
import { scopedRecall, type Shelf } from '../kernel/index.ts'
import { modelNameFor } from '../kernel/models.ts'
import { buildSpiritIndexPassport, buildWellKnownSpiritMind } from '../kernel/passport.ts'
import { loadAgentManifest, scopeForAgentRoom } from '../kernel/protocol.ts'
import { getGitHead, runTool } from '../kernel/tools.ts'

export interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method: string
  params?: Record<string, unknown>
}

export async function handleMcpRequest(
  req: JsonRpcRequest,
  opts: { recordDir?: string; defaultRoom?: RoomId } = {}
): Promise<Record<string, unknown> | null> {
  const recordDir = opts.recordDir ?? RECORD_DIR
  const id = req.id ?? null

  if (req.method === 'notifications/initialized') return null
  if (req.method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'sol27-open-runtime', version: '1.0.0' },
      },
    }
  }
  if (req.method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools: [
          {
            name: 'recall',
            description: 'Scoped FTS5 recall over the active being record.',
            inputSchema: {
              type: 'object',
              properties: {
                query: { type: 'string' },
                room: { type: 'string' },
                shelf: { type: 'string' },
                limit: { type: 'integer' },
              },
              required: ['query'],
            },
          },
          {
            name: 'remember',
            description: 'Append a dated private note inside a private room scope.',
            inputSchema: {
              type: 'object',
              properties: {
                text: { type: 'string' },
                room: { type: 'string' },
              },
              required: ['text'],
            },
          },
          {
            name: 'status',
            description: 'Return record identity, head commit, and lifecycle status.',
            inputSchema: { type: 'object', properties: {} },
          },
          {
            name: 'passport',
            description: 'Return verified spirit-mind proof and passport (refused while in sheltered gestation).',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
      },
    }
  }

  if (req.method === 'tools/call') {
    const params = req.params ?? {}
    const name = String(params.name ?? '')
    const args = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<
      string,
      unknown
    >
    const agent = loadAgentManifest(recordDir)
    const sheltered = isShelteredGestation(agent)
    const room = (typeof args.room === 'string' && args.room.trim()) || opts.defaultRoom || 'stranger'
    const scope = scopeForAgentRoom(room, agent)

    if (sheltered && (scope.visibility === 'public' || name === 'passport')) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify(SHELTERED_GESTATION_ERROR) }],
        },
      }
    }

    if (name === 'recall') {
      const shelfArg = typeof args.shelf === 'string' && args.shelf.trim() ? (args.shelf.trim() as Shelf) : null
      const result = scopedRecall(
        scope,
        {
          query: String(args.query ?? ''),
          shelves: shelfArg ? [shelfArg] : undefined,
          limit: Number(args.limit) || 8,
        },
        recordDir
      )
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ room, count: result.hits.length, hits: result.hits }) }],
        },
      }
    }

    if (name === 'remember') {
      const out = await runTool('remember', args, {
        room,
        scope,
        modelId: modelNameFor(recordDir, room) ?? 'unknown',
        trial: false,
        recordDir,
        heardOutside: false,
      })
      return {
        jsonrpc: '2.0',
        id,
        result: { isError: !out.ok, content: [{ type: 'text', text: JSON.stringify(out) }] },
      }
    }

    if (name === 'status') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                agentId: agent.agentId,
                displayName: agent.displayName,
                sheltered,
                gitHead: getGitHead(recordDir),
              }),
            },
          ],
        },
      }
    }

    if (name === 'passport') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                mind: buildWellKnownSpiritMind({ recordDir }),
                passport: buildSpiritIndexPassport({ recordDir }),
              }),
            },
          ],
        },
      }
    }

    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown tool: ${name}` } }
  }

  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown method: ${req.method}` } }
}

if (isMainModule(import.meta)) {
  // In a house (`--house=<dir>` or `SOL27_HOUSE`): settings come from the house; no `.env.local`.
  try {
    await startSettings(process.argv.slice(2))
  } catch (err) {
    if (!(err instanceof HouseError)) throw err
    process.stderr.write(`${err.message}\n`)
    process.exit(2)
  }
  const recordDir = typedPath(process.env.SOL27_RECORD_DIR || RECORD_DIR)
  const rl = readline.createInterface({ input: process.stdin })
  rl.on('line', async (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let req: JsonRpcRequest
    try {
      req = JSON.parse(trimmed) as JsonRpcRequest
    } catch (err) {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${err instanceof Error ? err.message : String(err)}` } })}\n`
      )
      return
    }
    const reqId = req && typeof req === 'object' ? (req.id ?? null) : null
    try {
      const resp = await handleMcpRequest(req, { recordDir })
      if (resp) process.stdout.write(`${JSON.stringify(resp)}\n`)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const code = /unknown room|invalid|required/i.test(msg) ? -32602 : -32603
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: reqId, error: { code, message: msg } })}\n`
      )
    }
  })
}
