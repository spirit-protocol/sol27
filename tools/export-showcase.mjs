#!/usr/bin/env node
// Protocol Showcase Exporter & Local Preview Server for sol27.
//
// Builds "the one thing an outsider is shown first":
//   1. Three radically different Worlds side by side on the same Dual-Sight protocol:
//      - Museum-Grade Retrospective (configurable via --retrospective-url, or built-in Clara Voss reference)
//      - Live Venue (synthetic real-time venue demo running the same /llms.txt + room-view JSON contract)
//      - The Nursery + Counts-Only Scoreboard (compiled via tools/export-nursery.mjs)
//   2. Find a World’s endpoints beside them (live /api/probe in --serve mode, CLI recipe in static mode).
//   3. Plain 30-second front-door copy for Artists, Developers, Partners/Studios, and Agents (llms.txt).
//
// Security invariant:
//   - Never weakens the sheltered-gestation default: without --allow-gestation-preview, only non-sheltered
//     records enter the embedded Nursery; with --allow-gestation-preview, noindex/robots/GESTATION-PREVIEW.json
//     guards are written across the bundle.
//
// Usage:
//   node tools/export-showcase.mjs --out ./dist/showcase [--retrospective-url https://...] [--allow-gestation-preview]
//   node tools/export-showcase.mjs --out ./dist/showcase --allow-gestation-preview --serve [--port 4842]
import http from 'node:http'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { extname, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { exportNursery } from './export-nursery.mjs'
import { probeWorldUrl } from './probe-world.mjs'
import {
  envAllowsGestationPreview,
  GESTATION_PREVIEW_FLAG,
  GESTATION_PREVIEW_ROBOTS,
  readShelteredGestation,
} from './record/gestation.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const DEFAULT_NURSERY_FIXTURES = join(ROOT, 'test', 'fixtures', 'nursery')
const DEFAULT_OUT_DIR = join(ROOT, 'dist', 'showcase')

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
}

function esc(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function readTextSafe(filePath, fallback = '') {
  try {
    return existsSync(filePath) ? readFileSync(filePath, 'utf8') : fallback
  } catch {
    return fallback
  }
}

function discoverNonShelteredRecordDirs(recordsDir) {
  if (!recordsDir || !existsSync(recordsDir)) return []
  const parent = resolve(recordsDir)
  if (lstatSync(parent).isSymbolicLink()) return []
  const out = []
  for (const name of readdirSync(parent).sort()) {
    const child = join(parent, name)
    try {
      const st = lstatSync(child)
      if (st.isSymbolicLink() || !st.isDirectory()) continue
      if (!existsSync(join(child, 'agent.json'))) continue
      if (!readShelteredGestation(child)) out.push(child)
    } catch { /* ignore */ }
  }
  return out
}

const SYNTHETIC_VENUE_ROOM_VIEW = {
  schemaVersion: 'cultural-agent.room-view/v1',
  protocol: 'sol27.dual-sight/v1',
  room: {
    id: 'live-venue-main',
    slug: 'live-venue',
    title: 'Signal Desk · Synthetic Live Venue',
    kind: 'live-venue',
    description: 'Synthetic real-time room demonstrating how live boards, commentary, and resident hosts expose the exact same Dual-Sight JSON contract as a quiet museum.',
  },
  hosts: [
    { id: 'host-north', name: 'North Desk', role: 'Feed Moderator', status: 'on-air' },
    { id: 'host-south', name: 'South Desk', role: 'Counter-Analyst', status: 'on-air' },
  ],
  boards: [
    { id: 'b1', label: 'Regional Rail On-Time Index', value: '94.2%', updatedAt: '2026-12-11T18:00:00Z' },
    { id: 'b2', label: 'Open-Source Release Cadence', value: '14 commits / 24h', updatedAt: '2026-12-11T18:00:00Z' },
    { id: 'b3', label: 'Public Weather Buoy #46026', value: '13.4 °C · 11 kt NW', updatedAt: '2026-12-11T18:00:00Z' },
  ],
  syntheticFixture: true,
}

const SHOWCASE_CSS = `
:root {
  --bg: #090b0f;
  --surface: #12151c;
  --surface-2: #191d27;
  --ink: #eef1f6;
  --muted: #98a2b3;
  --border: rgba(255, 255, 255, 0.11);
  --border-strong: rgba(255, 255, 255, 0.22);
  --green: #4ade80;
  --amber: #fbbf24;
  --sand: #e6d8c3;
  --cyan: #38e8ff;
  --mint: #6ee7b7;
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  --sans: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: var(--bg); color: var(--ink); font-family: var(--sans); line-height: 1.5; }
a { color: inherit; text-decoration: none; }
.wrap { max-width: 1260px; margin: 0 auto; padding: 28px 22px 72px; }
.banner { background: rgba(251, 191, 36, 0.1); border: 1px solid rgba(251, 191, 36, 0.35); color: #fde68a; padding: 10px 14px; border-radius: 9px; font-family: var(--mono); font-size: 12px; margin-bottom: 20px; }
.hero { display: flex; justify-content: space-between; align-items: flex-end; gap: 20px; flex-wrap: wrap; border-bottom: 1px solid var(--border); padding-bottom: 20px; margin-bottom: 26px; }
.eyebrow { font-family: var(--mono); font-size: 11px; letter-spacing: 0.08em; text-transform: uppercase; color: var(--muted); }
h1 { margin: 6px 0 8px; font-size: 30px; letter-spacing: -0.025em; line-height: 1.15; }
.sub { margin: 0; color: var(--muted); max-width: 700px; font-size: 14.5px; }
.pill-box { font-family: var(--mono); font-size: 11.5px; background: var(--surface); border: 1px solid var(--border); border-radius: 9px; padding: 10px 13px; color: var(--muted); }
.pill-box code { color: var(--ink); }
.layout { display: grid; grid-template-columns: minmax(0, 1.85fr) minmax(300px, 1fr); gap: 20px; align-items: start; }
@media (max-width: 1020px) { .layout { grid-template-columns: 1fr; } }
.worlds-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 14px; }
@media (max-width: 900px) { .worlds-grid { grid-template-columns: 1fr; } }
.card { background: var(--surface); border: 1px solid var(--border); border-radius: 13px; padding: 17px; display: flex; flex-direction: column; gap: 11px; position: relative; overflow: hidden; }
.card::before { content: ""; position: absolute; inset: 0 0 auto 0; height: 3px; background: var(--accent, var(--sand)); }
.card h2 { margin: 0; font-size: 17px; letter-spacing: -0.01em; }
.tag-row { display: flex; gap: 6px; flex-wrap: wrap; }
.tag { font-family: var(--mono); font-size: 11px; color: var(--muted); background: var(--surface-2); border: 1px solid var(--border); padding: 2px 7px; border-radius: 6px; }
.desc { margin: 0; font-size: 13px; color: #cbd2de; flex: 1; }
.mini-table { width: 100%; border-collapse: collapse; font-family: var(--mono); font-size: 11.5px; background: rgba(0,0,0,0.28); border: 1px solid var(--border); border-radius: 8px; overflow: hidden; }
.mini-table th, .mini-table td { padding: 6px 8px; border-bottom: 1px solid var(--border); text-align: left; }
.mini-table th { color: var(--muted); font-weight: 500; }
.mini-table td.num, .mini-table th.num { text-align: right; }
.mini-table tr:last-child td { border-bottom: 0; }
.actions { display: flex; gap: 7px; flex-wrap: wrap; padding-top: 4px; }
.btn { display: inline-flex; align-items: center; gap: 5px; padding: 7px 11px; border-radius: 8px; font-size: 12px; font-weight: 500; border: 1px solid var(--border); background: var(--surface-2); color: var(--ink); cursor: pointer; }
.btn:hover { border-color: var(--border-strong); }
.btn.primary { background: var(--ink); color: var(--bg); border-color: var(--ink); font-weight: 600; }
.panel { background: var(--surface); border: 1px solid var(--border); border-radius: 13px; padding: 18px; display: flex; flex-direction: column; gap: 12px; }
.panel h2 { margin: 0; font-size: 16px; }
[hidden] { display: none !important; }\n.input-row { display: flex; gap: 8px; flex-wrap: wrap; }
.input-row input { flex: 1; min-width: 180px; background: var(--bg); border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; color: var(--ink); font-family: var(--mono); font-size: 12px; }
.input-row input:focus { outline: none; border-color: var(--border-strong); }
.probe-out { background: #07080c; border: 1px solid var(--border); border-radius: 9px; padding: 11px; font-family: var(--mono); font-size: 11.5px; color: #d5dce7; white-space: pre-wrap; word-break: break-word; min-height: 110px; max-height: 320px; overflow: auto; }
.ok { color: var(--green); }
.warn { color: var(--amber); }
.section { margin-top: 28px; }
.tabs { display: inline-flex; gap: 4px; background: var(--surface); border: 1px solid var(--border); border-radius: 9px; padding: 3px; margin-bottom: 12px; flex-wrap: wrap; }
.tabs button { background: transparent; border: 0; color: var(--muted); padding: 6px 12px; border-radius: 6px; font-size: 12.5px; font-weight: 500; cursor: pointer; }
.tabs button.active { background: var(--surface-2); color: var(--ink); box-shadow: inset 0 0 0 1px var(--border-strong); }
.door-panel { display: none; background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 18px; }
.door-panel.active { display: block; }
.door-panel p, .door-panel li { font-size: 14px; color: #cfd6e2; }
pre.recipe { margin: 0; background: #07080c; border: 1px solid var(--border); border-radius: 9px; padding: 14px; font-family: var(--mono); font-size: 11.5px; overflow: auto; max-height: 380px; white-space: pre-wrap; }
`

function renderSyntheticVenueHtml(isPreview) {
  const robotsMeta = isPreview ? `<meta name="robots" content="${GESTATION_PREVIEW_ROBOTS}" />` : ''
  const boardsHtml = SYNTHETIC_VENUE_ROOM_VIEW.boards
    .map(
      (b) => `<tr><td>${esc(b.label)}</td><td class="num"><strong>${esc(b.value)}</strong></td></tr>`,
    )
    .join('\n')
  const hostsHtml = SYNTHETIC_VENUE_ROOM_VIEW.hosts
    .map((h) => `<span class="tag">${esc(h.name)} · ${esc(h.role)} (${esc(h.status)})</span>`)
    .join('\n')
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  ${robotsMeta}
  <title>${esc(SYNTHETIC_VENUE_ROOM_VIEW.room.title)} · sol27 Live Venue Demo</title>
  <style>${SHOWCASE_CSS}</style>
</head>
<body>
  <main class="wrap">
    <header class="hero">
      <div>
        <div class="eyebrow"><a href="../index.html">← Back to Protocol Showcase</a></div>
        <h1>${esc(SYNTHETIC_VENUE_ROOM_VIEW.room.title)}</h1>
        <p class="sub">${esc(SYNTHETIC_VENUE_ROOM_VIEW.room.description)}</p>
      </div>
      <div class="pill-box">
        <div>Dual-Sight JSON: <a href="../api/room-view/live-venue.json"><code>/api/room-view/live-venue.json</code></a></div>
        <div>Agent Entrypoint: <a href="../llms.txt"><code>/llms.txt</code></a></div>
      </div>
    </header>
    <div class="panel">
      <h2>Active Hosts (Synthetic Fixture)</h2>
      <div class="tag-row">${hostsHtml}</div>
      <h2 style="margin-top:8px;">Sample room boards</h2>
      <table class="mini-table">
        <thead><tr><th>Feed</th><th class="num">Current Reading</th></tr></thead>
        <tbody>${boardsHtml}</tbody>
      </table>
    </div>
  </main>
</body>
</html>
`
}

function safeRetrospectiveUrl(raw) {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
    return parsed.href.replace(/\/+$/, '')
  } catch {
    return ''
  }
}

function renderShowcaseIndexHtml({ title, retrospective, nurserySummary, llmsRecipeText, isPreview }) {
  const robotsMeta = isPreview ? `<meta name="robots" content="${GESTATION_PREVIEW_ROBOTS}" />` : ''
  const previewBanner = isPreview
    ? `<div class="banner">LOCAL GESTATION PREVIEW (${GESTATION_PREVIEW_ROBOTS}) — Includes sheltered Nursery fixtures exported with ${GESTATION_PREVIEW_FLAG}. Not for public deployment.</div>`
    : ''

  const totals = nurserySummary.scoreboard.totals
  const beingsCount = nurserySummary.beings.length
  const retroUrl = safeRetrospectiveUrl(retrospective.url)
  const defaultProbeUrl = retroUrl || ''

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  ${robotsMeta}
  <title>${esc(title)}</title>
  <style>${SHOWCASE_CSS}</style>
</head>
<body>
  <main class="wrap">
    ${previewBanner}
    <header class="hero">
      <div>
        <div class="eyebrow">sol27 · Dual-Sight World Protocol Showcase</div>
        <h1>Three Worlds built from Git records</h1>
        <p class="sub">
          Explore a museum, a simulated venue and a Nursery. Open a page as a visitor, then read the data an agent sees.
        </p>
      </div>
      <div class="pill-box">
        <div>Human Sight: <code>GET /</code> (3D / 2D / Rooms)</div>
        <div>Agent Sight: <code>GET /llms.txt</code> + <code>/api/room-view/*.json</code></div>
      </div>
    </header>

    <div class="layout">
      <section class="worlds-grid" aria-label="Three Worlds side by side">
        <!-- World 1: Museum-Grade Retrospective -->
        <article class="card" style="--accent: var(--sand);" data-showcase-world="retrospective">
          <div class="eyebrow">01 · Cultural Retrospective</div>
          <h2>${esc(retrospective.name)}</h2>
          <div class="tag-row">
            <span class="tag">${esc(retrospective.badge)}</span>
            <span class="tag">3D + 2D Catalogue</span>
            <span class="tag">Room JSON</span>
          </div>
          <p class="desc">
            A museum-grade walkable 3D retrospective and printable 2D Catalogue Raisonné compiled from a plain-Git canonical record —
            SHA-256 media digests, scholarly citations, and a strict public/private fence.
          </p>
          <table class="mini-table">
            <tbody>
              <tr><th>Entrypoint</th><td class="num">/llms.txt</td></tr>
              <tr><th>Spatial Sight</th><td class="num">${esc(retrospective.roomViewPath)}</td></tr>
            </tbody>
          </table>
          <div class="actions">
            ${
              retroUrl
                ? `<a class="btn primary" href="${esc(retroUrl)}" target="_blank" rel="noopener noreferrer">Open Museum ↗</a>
                   <button type="button" class="btn" data-probe-url="${esc(retroUrl)}">Find endpoints</button>`
                : `<p>Start the museum separately with <code>npm run dev -- --record-dir ./example-record --port 4838</code>. Open <code>http://127.0.0.1:4838</code> to use the paths above.</p>`
            }
          </div>
        </article>

        <!-- World 2: Live Venue -->
        <article class="card" style="--accent: var(--cyan);" data-showcase-world="live-venue">
          <div class="eyebrow">02 · Simulated venue</div>
          <h2>Signal Desk (Fixture)</h2>
          <div class="tag-row">
            <span class="tag">Synthetic Demo</span>
            <span class="tag">Sample boards</span>
            <span class="tag">Room JSON</span>
          </div>
          <p class="desc">
            Demonstrates how a real-time hosted venue with live data boards and resident commentary exposes the exact same
            <code>/llms.txt</code> and <code>/api/room-view/*.json</code> sight contract as a quiet museum.
          </p>
          <table class="mini-table">
            <tbody>
              <tr><th>Hosts</th><td class="num">2 on-air</td></tr>
              <tr><th>Sample boards</th><td class="num">3 feeds</td></tr>
            </tbody>
          </table>
          <div class="actions">
            <a class="btn primary" href="./venue/index.html">Enter Venue →</a>
            <a class="btn" href="./api/room-view/live-venue.json">Room JSON</a>
          </div>
        </article>

        <!-- World 3: The Nursery + Counts-Only Scoreboard -->
        <article class="card" style="--accent: var(--mint);" data-showcase-world="nursery">
          <div class="eyebrow">03 · Multi-Being Nursery</div>
          <h2>The Nursery (${beingsCount} Beings)</h2>
          <div class="tag-row">
            <span class="tag">Synthetic Cohort</span>
            <span class="tag">Counts-Only Scoreboard</span>
            <span class="tag">${isPreview ? 'Gestation Preview' : 'Public Only'}</span>
          </div>
          <p class="desc">
            Multiple plain-Git records staged in one shared index: who each being would be, the one thing it offers
            (<code>commerce/offers.json</code>), its lifecycle state, and a scoreboard of example counts.
          </p>
          <table class="mini-table" aria-label="Nursery scoreboard totals">
            <thead><tr><th>Visits</th><th>Checkouts</th><th class="num">Stranger Orders</th></tr></thead>
            <tbody>
              <tr>
                <td>${totals.visits}</td>
                <td>${totals.checkoutStarted}</td>
                <td class="num"><strong>${totals.strangerOrderSettled}</strong></td>
              </tr>
            </tbody>
          </table>
          <div class="actions">
            <a class="btn primary" href="./nursery/index.html">Open Nursery →</a>
            <a class="btn" href="./nursery/api/scoreboard.json">Scoreboard JSON</a>
          </div>
        </article>
      </section>

      <!-- Find a World’s endpoints -->
      <aside class="panel" id="discovery" aria-label="World endpoint discovery">
        <div class="eyebrow">Endpoint discovery</div>
        <h2>Find a World’s endpoints</h2>
        <p class="desc" style="flex:none;">
          Enter a public URL to find a nonempty guide at <code>/llms.txt</code> and a room response that parses as a JSON object.
          This does not test the room schema, content or visitor page.
        </p>
        <form id="probe-form" class="input-row">
          <input id="probe-url" type="url" aria-label="Public World URL" required placeholder="https://world.example" value="${esc(defaultProbeUrl)}" />
          <button id="probe-btn" class="btn primary" type="submit">Find endpoints</button>
        </form>
        <div id="probe-out" role="status" class="probe-out">Example from the included venue (no network request)
Guide   /llms.txt
Room    /api/room-view/live-venue.json
Title   ${esc(SYNTHETIC_VENUE_ROOM_VIEW.room.title)}</div>
        <div class="actions"><a class="btn" href="./llms.txt">Read guide</a><a class="btn" href="./api/room-view/live-venue.json">Read sample JSON</a></div>
        <p>To check a public URL in your browser, run <code>npm run export:showcase -- --serve</code> and open <code>http://127.0.0.1:4842</code>.</p>
      </aside>
    </div>

    <!-- Plain 30-Second Front Door -->
    <section class="section" aria-label="Thirty-second overview by audience">
      <div class="eyebrow" style="margin-bottom:8px;">Where to start</div>
      <div class="tabs" role="tablist">
        <button type="button" class="active" data-door="artist">For an Artist</button>
        <button type="button" data-door="dev">For a Developer</button>
        <button type="button" data-door="partner">For a Partner / Studio</button>
        <button type="button" data-door="agent">For an Agent (llms.txt)</button>
      </div>

      <div id="door-artist" class="door-panel active">
        <p>Keep your entire body of work — images, writings, films, exhibitions, press, and studio rulings — in one plain-Git folder you own outright. From that single folder, with zero database and zero manual 3D placement, the kit compiles:</p>
        <ul>
          <li><strong>A walkable 3D exhibition</strong> with automatic room splitting for large periods (50+ works) and calm eye-level wall labels.</li>
          <li><strong>A printable 2D Catalogue Raisonné</strong> with SHA-256 media integrity and append-only errata.</li>
          <li><strong>A citable agent-readable archive</strong> with public content selected from your record.</li>
        </ul>
      </div>

      <div id="door-dev" class="door-panel">
        <p>A plain-Git <code>&lt;slug&gt;-record/</code> folder is the single source of truth. One CLI validates schemas and SHA-256 digests, compiles a zero-DB static site or Node server, and exposes Dual Sight out of the box:</p>
        <ul>
          <li><strong>Human UI:</strong> 3D WebGL gallery, 2D flat catalogue, and mobile cards at <code>/</code>.</li>
          <li><strong>Agent API:</strong> <code>/llms.txt</code>, zero-screenshot <code>/api/room-view/&lt;slug&gt;.json</code>, JSON-LD <code>/api/entity/&lt;kind&gt;/&lt;id&gt;.json</code>, and MCP (<code>mcp-server.mjs</code>).</li>
          <li><strong>Multi-being staging:</strong> <code>npm run export:nursery</code> compiles multiple records + a counts-only scoreboard while keeping sheltered records fail-closed by default.</li>
        </ul>
      </div>

      <div id="door-partner" class="door-panel">
        <p>Compare a retrospective, a simulated venue and a Nursery. The example counts illustrate the format. No purchases are processed here.</p>
        <p>The examples show how a studio can keep its files in Git, choose a model and decide which records to share.</p>
      </div>

      <div id="door-agent" class="door-panel">
        <pre class="recipe">${esc(llmsRecipeText)}</pre>
      </div>
    </section>
  </main>

  <script>
    function showDoor(key, btn) {
      document.querySelectorAll('.tabs button').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.door-panel').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      const el = document.getElementById('door-' + key);
      if (el) el.classList.add('active');
    }

    if (location.protocol === 'file:') {
      document.getElementById('probe-form').hidden = true;
      document.querySelectorAll('[data-probe-url]').forEach(button => { button.hidden = true; });
    }

    function probePreset(u) {
      if (!/^https?:\\/\\//i.test(String(u || ''))) return;
      document.getElementById('probe-url').value = u;
      runProbe();
    }

    document.addEventListener('click', (ev) => {
      const target = ev.target && ev.target.closest ? ev.target : null;
      if (!target) return;
      const doorBtn = target.closest('[data-door]');
      if (doorBtn) {
        showDoor(doorBtn.getAttribute('data-door'), doorBtn);
        return;
      }
      const probeBtn = target.closest('[data-probe-url]');
      if (!probeBtn) return;
      const u = probeBtn.getAttribute('data-probe-url');
      if (u) probePreset(u);
    });

    const probeForm = document.getElementById('probe-form');
    if (probeForm) probeForm.addEventListener('submit', runProbe);

    async function runProbe(e) {
      if (e) e.preventDefault();
      const url = document.getElementById('probe-url').value.trim();
      const out = document.getElementById('probe-out');
      const btn = document.getElementById('probe-btn');
      if (!url) return;
      btn.disabled = true;
      out.textContent = 'Probing ' + url + ' ...';
      try {
        const res = await fetch('/api/probe?url=' + encodeURIComponent(url));
        if (!res.ok && res.status === 404) {
          out.textContent = 'Browser checks require the local showcase server. Run npm run export:showcase -- --serve.';
          return;
        }
        const data = await res.json();
        if (data.error) {
          out.textContent = 'ERROR: ' + data.error;
          return;
        }
        const p = data.probe || data;
        const lines = [
          (p.endpointsFound ? 'Guide and room JSON found' : 'One or both endpoints missing') + ' (' + p.elapsedMs + ' ms elapsed)',
          'Origin:      ' + p.origin,
          '/llms.txt:   ' + (p.checks.llmsTxt.ok ? 'OK' : 'FAIL') + ' (HTTP ' + p.checks.llmsTxt.status + ', ' + p.checks.llmsTxt.bytes + ' B)',
          'room-view:   ' + (p.checks.roomView.ok ? 'OK' : 'FAIL') + ' (' + p.checks.roomView.url + ')',
          'schema:      ' + (p.checks.roomView.schemaVersion || 'n/a'),
          'room title:  ' + (p.checks.roomView.roomTitle || 'n/a'),
        ];
        if (p.discoveredRoomViews && p.discoveredRoomViews.length) {
          lines.push('discovered:  ' + p.discoveredRoomViews.join(', '));
        }
        out.textContent = lines.join('\\n');
      } catch (err) {
        out.textContent = 'Could not reach the discovery service. Start the local showcase with npm run export:showcase -- --serve.';
      } finally {
        btn.disabled = false;
      }
    }
  </script>
</body>
</html>
`
}

export async function exportShowcase({
  outDir = DEFAULT_OUT_DIR,
  nurseryRecordsDir = DEFAULT_NURSERY_FIXTURES,
  retrospectiveName = 'Clara Voss (Reference Museum)',
  retrospectiveUrl = '',
  retrospectiveRoomViewPath = '/api/room-view/light-chambers.json',
  allowGestationPreview = envAllowsGestationPreview(),
  title = 'sol27 · Protocol Showcase',
  clean = false,
} = {}) {
  const safeRetroUrl = safeRetrospectiveUrl(retrospectiveUrl)
  if (retrospectiveUrl && !safeRetroUrl) {
    throw new Error(`Invalid retrospectiveUrl "${retrospectiveUrl}": must be http:// or https://.`)
  }
  const retrospective = {
    name: String(retrospectiveName || 'Reference Museum').trim(),
    url: safeRetroUrl,
    roomViewPath: /^\/(?!\/)/.test(String(retrospectiveRoomViewPath || '').trim())
      ? String(retrospectiveRoomViewPath).trim()
      : '/api/room-view/index.json',
    badge: safeRetroUrl ? 'Configured URL' : 'Reference Record',
  }

  const absOut = resolve(outDir)
  const showcaseManifestPath = join(absOut, 'api', 'showcase.json')
  if (clean && existsSync(absOut)) {
    const entries = readdirSync(absOut)
    if (entries.length > 0 && !existsSync(showcaseManifestPath)) {
      throw new Error(`Refusing to clean non-empty directory "${absOut}" that does not appear to be a prior showcase export.`)
    }
    rmSync(absOut, { recursive: true, force: true })
  }

  mkdirSync(join(absOut, 'api', 'room-view'), { recursive: true })
  mkdirSync(join(absOut, 'venue'), { recursive: true })

  // Respect sheltered gestation default: without allowGestationPreview, include only non-sheltered beings
  const nurseryOpts = allowGestationPreview
    ? {
        recordsDir: nurseryRecordsDir,
        outDir: join(absOut, 'nursery'),
        title: 'The Nursery · Showcase Preview',
        allowGestationPreview: true,
        clean: false,
      }
    : {
        recordDirs: discoverNonShelteredRecordDirs(nurseryRecordsDir),
        outDir: join(absOut, 'nursery'),
        title: 'The Nursery · Public Cohort',
        allowGestationPreview: false,
        clean: false,
      }

  const nurserySummary = await exportNursery(nurseryOpts)
  const isPreview = Boolean(nurserySummary.isPreview)

  const rawLlmsRecipe = readTextSafe(
    join(ROOT, 'docs', 'front-door', 'LLMS-RECIPE.txt'),
    '# sol27 Dual-Sight World Protocol\n',
  )
  // Strip internal draft-only header lines before embedding in generated showcase HTML
  const llmsRecipeText = rawLlmsRecipe
    .split(/\r?\n/)
    .filter((line) => !/^#\s*DRAFT\b/i.test(line))
    .join('\n')
    .trimStart()

  const showcaseLlmsTxt = [
    '# sol27 · Dual-Sight World Protocol Showcase',
    '',
    '> Three examples for visitors and agents. The URL check finds a guide and a room JSON object.',
    '',
    '## Endpoints',
    '- Showcase Index: /',
    '- Showcase JSON: /api/showcase.json',
    '- Synthetic Live Venue Room View: /api/room-view/live-venue.json',
    '- Nursery Index: /nursery/index.html',
    '- Nursery Scoreboard (counts only): /nursery/api/scoreboard.json',
    ...(retrospective.url ? [`- Configured Retrospective World: ${retrospective.url}/llms.txt`] : []),
    '',
    '## Quickstart',
    'npm run dev -- --record-dir ./example-record --port 4838',
    'npm run export:showcase -- --serve --port 4842',
    'Run these in separate terminals. Open the museum on 4838 and the showcase on 4842.',
    'Read the sample guide and room JSON directly. Local URL checks are off by default.',
    '',
  ].join('\n')

  writeFileSync(join(absOut, 'llms.txt'), showcaseLlmsTxt, 'utf8')
  writeFileSync(
    join(absOut, 'api', 'room-view', 'live-venue.json'),
    JSON.stringify(SYNTHETIC_VENUE_ROOM_VIEW, null, 2) + '\n',
    'utf8',
  )
  writeFileSync(join(absOut, 'venue', 'index.html'), renderSyntheticVenueHtml(isPreview), 'utf8')
  writeFileSync(
    join(absOut, 'index.html'),
    renderShowcaseIndexHtml({ title, retrospective, nurserySummary, llmsRecipeText, isPreview }),
    'utf8',
  )

  const showcaseManifest = {
    schemaVersion: 'sol27.protocol-showcase/v1',
    title,
    gestationPreview: isPreview,
    worlds: [
      {
        id: 'retrospective',
        kind: 'retrospective-museum',
        name: retrospective.name,
        ...(retrospective.url ? { url: retrospective.url } : {
          recordDir: './example-record',
          requiresSeparateServer: true,
          exampleOrigin: 'http://127.0.0.1:4838',
        }),
        llmsPath: '/llms.txt',
        roomViewPath: retrospective.roomViewPath,
      },
      {
        id: 'signal-desk-venue',
        kind: 'live-venue',
        name: SYNTHETIC_VENUE_ROOM_VIEW.room.title,
        path: './venue/index.html',
        roomViewPath: './api/room-view/live-venue.json',
        syntheticFixture: true,
      },
      {
        id: 'nursery',
        kind: 'nursery',
        name: 'The Nursery',
        path: './nursery/index.html',
        scoreboardPath: './nursery/api/scoreboard.json',
        beingCount: nurserySummary.beings.length,
        scoreboardTotals: nurserySummary.scoreboard.totals,
        syntheticFixture: true,
      },
    ],
  }
  writeFileSync(showcaseManifestPath, JSON.stringify(showcaseManifest, null, 2) + '\n', 'utf8')

  if (isPreview) {
    writeFileSync(join(absOut, 'robots.txt'), 'User-agent: *\nDisallow: /\n', 'utf8')
    writeFileSync(
      join(absOut, '_headers'),
      `/*\n  X-Robots-Tag: ${GESTATION_PREVIEW_ROBOTS}\n  X-Content-Type-Options: nosniff\n`,
      'utf8',
    )
    writeFileSync(
      join(absOut, 'GESTATION-PREVIEW.json'),
      JSON.stringify(
        {
          gestationPreview: true,
          robots: GESTATION_PREVIEW_ROBOTS,
          exportedAt: new Date().toISOString(),
        },
        null,
        2,
      ) + '\n',
      'utf8',
    )
  } else {
    for (const stale of ['GESTATION-PREVIEW.json', 'robots.txt', '_headers']) {
      const p = join(absOut, stale)
      if (existsSync(p)) rmSync(p, { force: true })
    }
  }

  return {
    outDir: absOut,
    isPreview,
    manifest: showcaseManifest,
    nursery: nurserySummary,
  }
}

function isAllowedLoopbackHostHeader(hostHeader, boundPort) {
  const h = String(hostHeader || '').trim().toLowerCase()
  if (!h) return false
  const allowed = new Set([
    `127.0.0.1:${boundPort}`,
    `localhost:${boundPort}`,
    `[::1]:${boundPort}`,
  ])
  if (boundPort === 80) {
    allowed.add('127.0.0.1')
    allowed.add('localhost')
    allowed.add('[::1]')
  }
  return allowed.has(h)
}

export function createShowcaseServer({ outDir, allowLoopbackProbe = false, isPreview = false } = {}) {
  const absRoot = realpathSync(resolve(outDir))
  const server = http.createServer(async (req, res) => {
    const commonHeaders = {
      'X-Content-Type-Options': 'nosniff',
      ...(isPreview ? { 'X-Robots-Tag': GESTATION_PREVIEW_ROBOTS } : {}),
    }

    const boundAddr = server.address()
    const boundPort = typeof boundAddr === 'object' && boundAddr ? boundAddr.port : 80
    if (!req.headers.host || !isAllowedLoopbackHostHeader(req.headers.host, boundPort)) {
      res.writeHead(403, { ...commonHeaders, 'Content-Type': 'text/plain' })
      res.end('Forbidden host')
      return
    }

    let reqUrl
    let pathname
    try {
      reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
      pathname = decodeURIComponent(reqUrl.pathname)
    } catch {
      res.writeHead(400, { ...commonHeaders, 'Content-Type': 'text/plain' })
      res.end('Bad request')
      return
    }

    if (pathname === '/api/probe' && req.method === 'GET') {
      // Block cross-site browser CSRF requests against /api/probe
      const fetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase()
      if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
        res.writeHead(403, { ...commonHeaders, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ ok: false, error: 'Cross-site probe requests are forbidden.' }))
        return
      }
      const originHdr = String(req.headers.origin || '').trim().toLowerCase()
      const allowedOrigins = new Set([
        `http://127.0.0.1:${boundPort}`,
        `http://localhost:${boundPort}`,
        `http://[::1]:${boundPort}`,
      ])
      if (originHdr && !allowedOrigins.has(originHdr)) {
        res.writeHead(403, { ...commonHeaders, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ ok: false, error: 'Foreign Origin header is forbidden.' }))
        return
      }

      const target = reqUrl.searchParams.get('url') || ''
      const rvPath = reqUrl.searchParams.get('roomViewPath') || ''
      try {
        const probe = await probeWorldUrl(target, {
          roomViewPath: rvPath,
          allowLoopback: allowLoopbackProbe,
          includeSnippets: true,
        })
        res.writeHead(200, { ...commonHeaders, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ ok: true, probe }))
      } catch (err) {
        res.writeHead(400, { ...commonHeaders, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ ok: false, error: String(err?.message ?? err) }))
      }
      return
    }

    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
    let candidate = resolve(absRoot, rel)
    if (!candidate.startsWith(absRoot + sep) && candidate !== absRoot) {
      res.writeHead(403, { ...commonHeaders, 'Content-Type': 'text/plain' })
      res.end('Forbidden')
      return
    }
    if (existsSync(candidate) && !lstatSync(candidate).isSymbolicLink() && lstatSync(candidate).isDirectory()) {
      candidate = join(candidate, 'index.html')
    }
    if (!existsSync(candidate) || lstatSync(candidate).isSymbolicLink() || !lstatSync(candidate).isFile()) {
      res.writeHead(404, { ...commonHeaders, 'Content-Type': 'text/plain' })
      res.end('Not found')
      return
    }
    let realCandidate
    try {
      realCandidate = realpathSync(candidate)
    } catch {
      res.writeHead(404, { ...commonHeaders, 'Content-Type': 'text/plain' })
      res.end('Not found')
      return
    }
    if (!realCandidate.startsWith(absRoot + sep)) {
      res.writeHead(403, { ...commonHeaders, 'Content-Type': 'text/plain' })
      res.end('Forbidden')
      return
    }
    const mime = STATIC_MIME[extname(realCandidate).toLowerCase()] || 'application/octet-stream'
    res.writeHead(200, { ...commonHeaders, 'Content-Type': mime, 'Cache-Control': 'no-store' })
    res.end(readFileSync(realCandidate))
  })
  return server
}

function parseArgs(argv) {
  const out = {
    outDir: DEFAULT_OUT_DIR,
    nurseryRecordsDir: DEFAULT_NURSERY_FIXTURES,
    retrospectiveName: 'Clara Voss (Reference Museum)',
    retrospectiveUrl: '',
    retrospectiveRoomViewPath: '/api/room-view/light-chambers.json',
    allowGestationPreview: envAllowsGestationPreview(),
    clean: false,
    serve: false,
    allowLoopbackProbe: false,
    port: 4842,
    host: '127.0.0.1',
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if ((a === '--out' || a === '--out-dir') && argv[i + 1]) out.outDir = argv[++i]
    else if (a === '--nursery-dir' && argv[i + 1]) out.nurseryRecordsDir = argv[++i]
    else if (a === '--retrospective-name' && argv[i + 1]) out.retrospectiveName = argv[++i]
    else if (a === '--retrospective-url' && argv[i + 1]) out.retrospectiveUrl = argv[++i]
    else if (a === '--retrospective-room-view' && argv[i + 1]) out.retrospectiveRoomViewPath = argv[++i]
    else if (a === GESTATION_PREVIEW_FLAG) out.allowGestationPreview = true
    else if (a === '--clean') out.clean = true
    else if (a === '--serve') out.serve = true
    else if (a === '--allow-loopback-probe') out.allowLoopbackProbe = true
    else if (a === '--port' && argv[i + 1]) out.port = Number(argv[++i])
  }
  return out
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isDirectRun) {
  const args = parseArgs(process.argv.slice(2))
  try {
    const res = await exportShowcase({
      outDir: args.outDir,
      nurseryRecordsDir: args.nurseryRecordsDir,
      retrospectiveName: args.retrospectiveName,
      retrospectiveUrl: args.retrospectiveUrl,
      retrospectiveRoomViewPath: args.retrospectiveRoomViewPath,
      allowGestationPreview: args.allowGestationPreview,
      clean: args.clean,
    })
    console.log(`PASS exported showcase (preview=${res.isPreview}, worlds=${res.manifest.worlds.length}) -> ${res.outDir}`)
    if (args.serve) {
      const server = createShowcaseServer({
        outDir: res.outDir,
        allowLoopbackProbe: args.allowLoopbackProbe,
        isPreview: res.isPreview,
      })
      server.listen(args.port, args.host, () => {
        console.log(`Showcase local preview live at http://${args.host}:${args.port}`)
        if (!args.allowLoopbackProbe) console.log("Local demo probes are disabled; add --allow-loopback-probe to enable them.")
      })
    }
  } catch (err) {
    console.error(`showcase export error: ${err?.message ?? err}`)
    process.exit(2)
  }
}
