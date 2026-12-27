// Shows a folder of plain files in this machine's own browser. On this machine only, until Ctrl-C.
import { spawn } from 'node:child_process'
import { createReadStream, realpathSync, statSync } from 'node:fs'
import http from 'node:http'
import { extname, join, sep } from 'node:path'

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.wasm': 'application/wasm',
  '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.avif': 'image/avif',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.mp4': 'video/mp4', '.webm': 'video/webm', '.pdf': 'application/pdf',
}

/** Serve `folder` on loopback, on `port` or any free one. Nothing hidden, and nothing a link leads to outside it. */
export async function serveFolder(folder, port = 4838) {
  const root = realpathSync(folder)
  const server = http.createServer((req, res) => {
    const end = (status, headers = {}) => res.writeHead(status, headers).end()
    if (req.method !== 'GET' && req.method !== 'HEAD') return end(405, { allow: 'GET, HEAD' })
    try {
      const asked = decodeURIComponent(new URL(req.url, 'http://x').pathname)
      if (asked.split('/').some((part) => part.startsWith('.'))) return end(404)
      let file = realpathSync(join(root, asked))
      if (file !== root && !file.startsWith(root + sep)) return end(404)
      if (statSync(file).isDirectory()) {
        if (!asked.endsWith('/')) return end(302, { location: `./${encodeURIComponent(asked.split('/').at(-1))}/` })
        file = join(file, 'index.html')
      }
      const { size } = statSync(file)
      res.writeHead(200, { 'content-type': TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream', 'content-length': size, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
      if (req.method === 'HEAD') return res.end()
      createReadStream(file).on('error', () => res.destroy()).pipe(res)
    } catch {
      end(404)
    }
  })
  const listen = (p) => new Promise((done, fail) => server.once('error', fail).listen(p, '127.0.0.1', done))
  await listen(port).catch((err) => (err.code === 'EADDRINUSE' ? listen(0) : Promise.reject(err)))
  return { server, address: `http://127.0.0.1:${server.address().port}/` }
}

/** For a person at a terminal: open it and stay. In a script nothing opens and nothing stays. */
export async function openForPerson(folder, path = '') {
  if (!process.stdout.isTTY) return
  const { address } = await serveFolder(folder)
  console.log(`\nOpen on this machine only: ${address}${path}\nPress Ctrl-C to end.`)
  const [command, ...args] = { darwin: ['open'], win32: ['cmd', '/c', 'start', ''] }[process.platform] ?? ['xdg-open']
  spawn(command, [...args, address + path], { stdio: 'ignore', detached: true }).on('error', () => {}).unref()
}
