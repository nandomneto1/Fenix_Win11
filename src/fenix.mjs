// FenixCLI bridge: citations from an Obsidian vault, a shared event history and a
// shared permission model, stored beside the Issuework sessions in the same
// SQLite database (ISSUEWORK_HOME/sessions.sqlite). The desktop client (AI Brain
// for Linux) reads and writes only the fenix_* tables; the sessions table keeps
// its 0.9.1 layout, so 0.9.1 can still open a migrated database.
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

export const FENIX_SCHEMA = 1
const sha256 = data => createHash('sha256').update(data).digest('hex')
const now = () => new Date().toISOString()

export const ACTIONS = Object.freeze({
  'vault.read': 'allow',        // read-only query of a vault index or notes
  'citation.write': 'allow',    // attach a citation to a session (Issuework DB only)
  'desktop.open': 'allow',      // open a session in AI Brain
  'provider.remote': 'ask',     // send selected context to a hosted API (DeepSeek, Grok)
  'context.vault-to-remote': 'deny', // send vault excerpts to a hosted API
  'test.run': 'ask',            // execute tests (still requires --allow-test)
  'apply': 'ask'                // write files (still requires the receipt)
})
const MODES = ['allow', 'ask', 'deny']

export function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, repo TEXT NOT NULL, document TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS fenix_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS fenix_citations (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, created_at TEXT NOT NULL, client TEXT NOT NULL,
      vault_root TEXT NOT NULL, vault_name TEXT NOT NULL, rel_path TEXT NOT NULL,
      line_start INTEGER NOT NULL, line_end INTEGER NOT NULL, excerpt TEXT NOT NULL, excerpt_sha256 TEXT NOT NULL,
      file_sha256 TEXT NOT NULL, atlas_node_id TEXT, atlas_label TEXT, atlas_community TEXT,
      query TEXT, source TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'ok', current TEXT, idem_key TEXT UNIQUE);
    CREATE INDEX IF NOT EXISTS fenix_citations_session ON fenix_citations(session_id);
    CREATE TABLE IF NOT EXISTS fenix_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, at TEXT NOT NULL, client TEXT NOT NULL,
      kind TEXT NOT NULL, payload TEXT NOT NULL, idem_key TEXT UNIQUE);
    CREATE INDEX IF NOT EXISTS fenix_events_session ON fenix_events(session_id, seq);
    CREATE TABLE IF NOT EXISTS fenix_permissions (
      project TEXT NOT NULL, action TEXT NOT NULL, mode TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL,
      PRIMARY KEY(project, action));
    CREATE TABLE IF NOT EXISTS fenix_permission_log (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, project TEXT NOT NULL, action TEXT NOT NULL,
      previous TEXT, mode TEXT, client TEXT NOT NULL, note TEXT);
  `)
  db.prepare("INSERT INTO fenix_meta VALUES ('schema', ?) ON CONFLICT(key) DO NOTHING").run(String(FENIX_SCHEMA))
  const v = Number(db.prepare("SELECT value FROM fenix_meta WHERE key='schema'").get().value)
  if (v > FENIX_SCHEMA) throw Error('This database uses a newer FenixCLI schema (' + v + '). Update Issuework.')
}

// ---------- vault access (read only) ----------

export function vaultRoot(dir) {
  if (!dir) dir = process.env.FENIX_VAULT
  if (!dir) throw Error('Choose a vault with --vault <folder> or set FENIX_VAULT')
  const root = fs.realpathSync.native(path.resolve(dir))
  if (!fs.statSync(root).isDirectory()) throw Error('The vault path must be a folder')
  return root
}
const toPosix = p => p.split(path.sep).join('/')
function safeNote(root, rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..'))
    throw Error('Use a path relative to the vault')
  const full = path.join(root, rel)
  const real = fs.existsSync(full) ? fs.realpathSync.native(full) : full
  if (real !== root && !real.startsWith(root + path.sep)) throw Error('The note path leaves the vault')
  return full
}
// Use the editor's LF coordinates for CRLF and classic CR notes as well.
const normalized = text => text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text
const decodeNote = bytes => bytes.toString('utf8').replace(/^\uFEFF/, '')
function hasLoneCR(bytes) {
  for (let i = bytes.indexOf(13); i >= 0; i = bytes.indexOf(13, i + 2)) {
    if (bytes[i + 1] !== 10) return true
  }
  return false
}
function readNote(root, rel) { return normalized(decodeNote(fs.readFileSync(safeNote(root, rel)))) }

const SKIP_DIRS = new Set(['.git', '.obsidian', '.trash', '.smart-env', '.backups', 'node_modules', 'graphify-out', '.ia-brain'])
export function listNotes(root) {
  const out = []
  const walk = dir => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name)) }
      else if (e.isFile() && e.name.toLowerCase().endsWith('.md')) out.push(toPosix(path.relative(root, path.join(dir, e.name))))
    }
  }
  walk(root)
  return out.sort()
}

// Same passage rules as graphify-out/english_retrieval.py: skip front matter,
// split at headings and at about 1,050 characters, keep the 1-based first line.
export function passages(body, maxChars = 1050, minWords = 8) {
  const lines = normalized(body).split('\n')
  let start = 0
  if (lines[0]?.trim() === '---') { const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---'); if (end > 0) start = end + 1 }
  const out = []
  let title = '', active = [], used = 0, first = start, fenced = false
  const emit = () => {
    const text = active.join('\n').trim()
    if ((text.match(/[\p{L}\p{N}]+/gu) || []).length >= minWords) out.push({ line: first + 1, lineEnd: first + active.length, section: title, body: text })
    active = []; used = 0
  }
  for (let i = start; i < lines.length; i++) {
    const line = lines[i]
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced
    const h = !fenced && /^#{1,6}[ \t]+(.+?)\s*#*\s*$/.exec(line)
    if (h) { emit(); title = h[1]; first = i; active = [line]; used = line.length; continue }
    if (used + line.length > maxChars && active.length) { emit(); first = i }
    if (!active.length) first = i
    active.push(line); used += line.length + 1
  }
  emit()
  return out
}

function ftsQuery(text) {
  const words = (text.normalize('NFC').match(/[\p{L}\p{N}]+/gu) || []).filter(w => w.length > 1)
  if (!words.length) throw Error('Supply search words')
  return words.map(w => '"' + w.replaceAll('"', '""') + '"').join(' AND ')
}

const indexPaths = { vault: 'graphify-out/english-retrieval.sqlite', local: '.ia-brain/retrieval/passages.sqlite' }

export function vaultIndexPath(root, choice = 'auto') {
  if (choice !== 'auto' && !Object.hasOwn(indexPaths, choice)) throw Error('Use --index auto, vault or local')
  const candidates = choice === 'auto' ? Object.values(indexPaths) : [indexPaths[choice]]
  for (const relative of candidates) {
    const info = fs.statSync(safeNote(root, relative), { throwIfNoEntry: false })
    if (!info) continue
    if (!info.isFile()) throw Error('Passage index is not a regular file: ' + relative)
    return relative
  }
  if (choice !== 'auto') throw Error('Missing ' + choice + ' passage index: ' + indexPaths[choice])
  return null
}

// The snapshot remains read-only. Keep its rankings and interleave hits from
// a transient FTS table, excluding deleted paths and obsolete passages.
function currentHits(root, relative, db, q, limit) {
  const stamp = db.prepare("PRAGMA table_info(documents)").all().some(c => c.name === 'stamp')
  const known = new Map(db.prepare('SELECT path,' + (stamp ? 'stamp' : 'NULL') + ' AS stamp FROM documents')
    .all().map(r => [r.path, r.stamp]))
  const snapshot = fs.statSync(path.join(root, relative), { bigint: true }).mtimeNs
  const current = new Set(), changed = []
  for (const rel of listNotes(root)) {
    if (rel.split('/').some(s => /^[._]/.test(s) || /^(?:archives?|backups|build|target|vendor|dist|third_party)$/i.test(s))
        || /jammer|jamming|bad[\s_-]*usb|keystroke injection|radio[\s_-]interference|electromagnetic[\s_-]pulse|(?:^|[^a-z0-9])emp(?:$|[^a-z0-9])/i.test(rel)) continue
    const st = fs.lstatSync(path.join(root, rel), { bigint: true, throwIfNoEntry: false })
    if (!st?.isFile()) continue
    const previous = known.get(rel)
    const modified = /^\d+:\d+$/.test(previous || '')
      ? previous !== String(st.size) + ':' + String(st.mtimeNs / 100n * 100n)
      : st.mtimeNs / 100n >= snapshot / 100n
    if (known.has(rel) && !modified) current.add(rel)
    else if (st.size <= 32n * 1024n * 1024n) changed.push(rel)
  }
  const original = []
  const rows = db.prepare(`SELECT d.path AS path, d.title AS title, p.line AS line, p.section AS section, p.body AS body,
    bm25(lexical,5.0,0.5,1.6,1.0) AS score FROM lexical JOIN passages p ON p.id=lexical.rowid
    JOIN documents d ON d.id=p.doc WHERE lexical MATCH ? ORDER BY score, p.id`).iterate(q)
  for (const r of rows) {
    if (current.has(r.path)) original.push(r)
    if (original.length >= limit) break
  }
  if (!changed.length) return original
  const mem = new DatabaseSync(':memory:')
  try {
    mem.exec("CREATE VIRTUAL TABLE lexical USING fts5(path UNINDEXED,title,section,body,line UNINDEXED,tokenize='porter unicode61 remove_diacritics 2')")
    const insert = mem.prepare('INSERT INTO lexical VALUES (?,?,?,?,?)')
    for (const rel of changed) {
      const body = readNote(root, rel)
      if (body.includes('\0')) continue
      const title = /^#\s+(.+)$/m.exec(body)?.[1] || path.posix.parse(rel).name
      for (const p of passages(body, 1050, 1)) insert.run(rel, title, p.section, p.body, p.line)
    }
    const live = mem.prepare('SELECT path,title,line,section,body,bm25(lexical,0,5,1.6,1,0) AS score FROM lexical WHERE lexical MATCH ? ORDER BY score,rowid LIMIT ?').all(q, limit)
    return Array.from({length: limit}, (_, i) => [original[i], live[i]]).flat().filter(Boolean).slice(0, limit)
  } finally { mem.close() }
}

export function searchVault(dir, query, { limit = 5, index = 'auto' } = {}) {
  const root = vaultRoot(dir)
  const q = ftsQuery(query)
  const relative = vaultIndexPath(root, index)
  let results = [], source
  if (relative) {
    const url = pathToFileURL(path.join(root, relative))
    url.searchParams.set('mode', 'ro')
    if (relative === indexPaths.vault) url.searchParams.set('immutable', '1')
    const db = new DatabaseSync(url.href, { readOnly: true, timeout: 5000 })
    source = relative + ' (FTS5/BM25, read-only)'
    try {
      results = currentHits(root, relative, db, q, limit)
    } finally { db.close() }
  } else {
    source = 'notes scanned now (in-memory FTS5/BM25, no index file)'
    const mem = new DatabaseSync(':memory:')
    try {
      mem.exec("CREATE VIRTUAL TABLE lexical USING fts5(path UNINDEXED, title, section, body, line UNINDEXED, tokenize='porter unicode61 remove_diacritics 2')")
      const ins = mem.prepare('INSERT INTO lexical VALUES (?,?,?,?,?)')
      for (const rel of listNotes(root)) {
        const body = readNote(root, rel)
        for (const p of passages(body)) ins.run(rel, path.posix.basename(rel, '.md'), p.section, p.body, p.line)
      }
      results = mem.prepare('SELECT path, title, line, section, body, bm25(lexical,5.0,1.6,1.0) AS score FROM lexical WHERE lexical MATCH ? ORDER BY score LIMIT ?').all(q, limit)
    } finally { mem.close() }
  }
  return { root, query, source, results: results.map((r, i) => ({ rank: i + 1, path: r.path, title: r.title, line: Number(r.line), section: r.section, score: Math.round(r.score * 1000) / 1000, snippet: String(r.body).slice(0, 220) })) }
}

// ---------- Atlas lookup (reuses the curated graph; never rebuilds it) ----------
const atlasCache = new Map()
export function atlasNodeFor(root, rel) {
  const file = path.join(root, 'graphify-out', 'graph.json')
  if (!fs.existsSync(file)) return null
  const stat = fs.statSync(file)
  let entry = atlasCache.get(file)
  if (!entry || entry.mtime !== stat.mtimeMs) {
    const g = JSON.parse(fs.readFileSync(file, 'utf8'))
    const bySource = new Map()
    for (const n of g.nodes || []) if (n.source_file) {
      const k = n.source_file.replaceAll('\\', '/').normalize('NFC')
      if (!bySource.has(k)) bySource.set(k, [])
      bySource.get(k).push(n)
    }
    entry = { mtime: stat.mtimeMs, bySource }
    atlasCache.set(file, entry)
  }
  const nodes = entry.bySource.get(rel.normalize('NFC')) || []
  if (!nodes.length) return null
  const rank = n => (n.node_kind === 'page' ? 0 : n.node_kind === 'map' ? 1 : 2)
  const best = [...nodes].sort((a, b) => rank(a) - rank(b) || String(a.id).localeCompare(String(b.id)))[0]
  return { id: best.id, label: best.label, community: best.community_name ?? (best.community != null ? String(best.community) : null), candidates: nodes.length }
}

// ---------- citations ----------
function lineRange(text, from, to) {
  const lines = text.split('\n')
  if (!Number.isSafeInteger(from) || from < 1 || from > lines.length) throw Error('Line ' + from + ' is outside the note (1-' + lines.length + ')')
  to = Math.min(Math.max(to ?? from, from), lines.length)
  return { lines, from, to, excerpt: lines.slice(from - 1, to).join('\n') }
}
// A read-only index created before r32 can count lone CR as text. Remap
// its saved line only when the stored snippet identifies the old position.
function indexedLine(raw, text, hit) {
  if (!/\r(?!\n)/.test(raw) || !hit.snippet.trim()) return hit.line
  const prefix = raw.split(/\r?\n/, hit.line - 1).join('\n')
  const mapped = hit.line + (prefix.match(/\r/g)?.length ?? 0)
  if (mapped === hit.line) return hit.line
  const lines = text.split('\n')
  const snippet = normalized(hit.snippet).trim()
  function agrees(n) {
    const row = lines[n - 1]?.trim()
    return row && (snippet.startsWith(row) || row.startsWith(snippet) || row.includes(snippet))
  }
  if (agrees(hit.line)) return hit.line
  if (agrees(mapped)) return mapped
  throw Error('Cannot confirm this indexed line. Refresh the index or select the passage in the editor.')
}
function trimExcerpt(lines, from, to, maxChars = 700) {
  // Keep whole lines; stop at maxChars so the citation stays readable.
  let end = from, size = 0
  for (let i = from; i <= to; i++) { size += lines[i - 1].length + 1; end = i; if (size >= maxChars) break }
  while (end > from && !lines[end - 1].trim()) end--
  return { to: end, excerpt: lines.slice(from - 1, end).join('\n') }
}

export class Fenix {
  constructor(db, { client = 'cli' } = {}) { this.db = db; this.client = client; migrate(db) }
  static open(file, options) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const db = new DatabaseSync(file, { timeout: 5000 })
    db.exec('PRAGMA synchronous=FULL')
    return new Fenix(db, options)
  }
  tx(fn) { this.db.exec('BEGIN IMMEDIATE'); try { const r = fn(); this.db.exec('COMMIT'); return r } catch (e) { this.db.exec('ROLLBACK'); throw e } }
  session(id) {
    const row = this.db.prepare('SELECT repo, document FROM sessions WHERE id=?').get(id)
    if (!row) throw Error('Unknown session ' + id)
    const s = JSON.parse(row.document)
    return { id, repo: row.repo, phase: s.phase, issue: s.issue, provider: s.provider, model: s.model, history: s.history, receiptPending: s.phase === 'proposed' }
  }
  event(sessionId, kind, payload = {}, idemKey) {
    const key = idemKey ?? null
    const r = this.db.prepare('INSERT INTO fenix_events (session_id, at, client, kind, payload, idem_key) VALUES (?,?,?,?,?,?) ON CONFLICT(idem_key) DO NOTHING')
      .run(sessionId, now(), this.client, kind, JSON.stringify(payload), key)
    return r.changes === 1
  }
  history(sessionId) {
    const s = this.session(sessionId)
    const fenix = this.db.prepare('SELECT seq, at, client, kind, payload FROM fenix_events WHERE session_id=? ORDER BY seq').all(sessionId)
      .map(e => ({ seq: e.seq, at: e.at, client: e.client, kind: e.kind, payload: JSON.parse(e.payload) }))
    const merged = [...(s.history || []).map(h => ({ at: h.time, client: 'issuework', kind: 'session', payload: { event: h.event } })), ...fenix]
      .sort((a, b) => a.at < b.at ? -1 : a.at > b.at ? 1 : (a.seq ?? 0) - (b.seq ?? 0))
    return { session: s, events: merged }
  }

  // permissions ------------------------------------------------------------
  permission(project, action) {
    if (!Object.hasOwn(ACTIONS, action)) throw Error('Unknown action ' + action + '. Known: ' + Object.keys(ACTIONS).join(', '))
    const row = this.db.prepare('SELECT mode FROM fenix_permissions WHERE project=? AND action=?').get(project, action)
    return { project, action, mode: row?.mode ?? ACTIONS[action], explicit: !!row }
  }
  permissions(project) { return Object.keys(ACTIONS).map(a => this.permission(project, a)) }
  setPermission(project, action, mode, note) {
    if (mode !== null && !MODES.includes(mode)) throw Error('Use allow, ask or deny')
    return this.tx(() => {
      const before = this.permission(project, action)
      if (mode === null) this.db.prepare('DELETE FROM fenix_permissions WHERE project=? AND action=?').run(project, action)
      else this.db.prepare('INSERT INTO fenix_permissions VALUES (?,?,?,?,?) ON CONFLICT(project,action) DO UPDATE SET mode=excluded.mode, updated_at=excluded.updated_at, updated_by=excluded.updated_by')
        .run(project, action, mode, now(), this.client)
      this.db.prepare('INSERT INTO fenix_permission_log (at, project, action, previous, mode, client, note) VALUES (?,?,?,?,?,?,?)')
        .run(now(), project, action, before.mode, mode ?? ACTIONS[action] + ' (default)', this.client, note ?? null)
      return this.permission(project, action)
    })
  }
  permissionLog(project) { return this.db.prepare('SELECT * FROM fenix_permission_log WHERE project=? ORDER BY seq').all(project) }
  require(project, action) {
    const p = this.permission(project, action)
    if (p.mode === 'deny') throw Error('Permission denied for ' + action + ' in this project. Change it with: issuework permissions allow ' + action + ' --repo <root>')
    return p
  }

  // citations --------------------------------------------------------------
  cite(sessionId, { vault, query, index, pick = 1, path: rel, line, lineEnd, idemKey } = {}) {
    const s = this.session(sessionId)
    this.require(s.repo, 'vault.read'); this.require(s.repo, 'citation.write')
    const root = vaultRoot(vault)
    if (rel && index !== undefined) throw Error('Use --index with a --query citation')
    let source = 'path', hit
    if (!rel) {
      if (!query) throw Error('Supply --query <text> or --path <note> --line <n>')
      const found = searchVault(root, query, { index, limit: Math.max(pick, 5) })
      hit = found.results[pick - 1]
      if (!hit) throw Error('No vault passage matched ' + JSON.stringify(query))
      rel = hit.path; line = hit.line; source = found.source
    }
    // Hash and select from one snapshot even if a save replaces the file.
    const bytes = fs.readFileSync(safeNote(root, rel))
    const raw = decodeNote(bytes), text = normalized(raw)
    if (hit && Object.values(indexPaths).some(name => source.startsWith(name))) line = indexedLine(raw, text, hit)
    let range
    if (hit && !lineEnd) {
      const entries = passages(text)
      const p = entries.find(x => x.line === line) || entries.find(x => x.line <= line && x.lineEnd >= line)
      range = lineRange(text, line, p ? p.lineEnd : line)
    } else range = lineRange(text, Number(line), lineEnd === undefined ? undefined : Number(lineEnd))
    const t = trimExcerpt(range.lines, range.from, range.to)
    const excerpt = t.excerpt
    if (!excerpt.trim()) throw Error('Cannot cite a blank passage. Select lines containing text.')
    const atlas = atlasNodeFor(root, rel)
    const key = idemKey ?? sha256([sessionId, rel, range.from, t.to, sha256(excerpt)].join('\n'))
    const c = { id: 'cit-' + randomUUID(), session_id: sessionId, created_at: now(), client: this.client, vault_root: root,
      vault_name: path.basename(root), rel_path: rel, line_start: range.from, line_end: t.to, excerpt, excerpt_sha256: sha256(excerpt),
      file_sha256: sha256(bytes), atlas_node_id: atlas?.id ?? null, atlas_label: atlas?.label ?? null,
      atlas_community: atlas?.community ?? null, query: query ?? null, source, status: 'ok', current: null, idem_key: key }
    return this.tx(() => {
      const existing = this.db.prepare('SELECT * FROM fenix_citations WHERE idem_key=?').get(key)
      if (existing) return { ...existing, repeated: true }
      this.db.prepare(`INSERT INTO fenix_citations (${Object.keys(c).join(',')}) VALUES (${Object.keys(c).map(() => '?').join(',')})`).run(...Object.values(c))
      this.event(sessionId, 'citation.added', { citation: c.id, path: rel, lines: [range.from, t.to], atlas: c.atlas_node_id, query: c.query }, 'event:' + key)
      return { ...c, repeated: false }
    })
  }
  citations(sessionId) {
    this.session(sessionId)
    // The append-only citation table records insertion order in rowid.
    // Timestamps can tie or move backwards. IDs are random UUIDs.
    return this.db.prepare('SELECT * FROM fenix_citations WHERE session_id=? ORDER BY rowid').all(sessionId)
  }
  latestCitationTarget(sessionId) {
    this.session(sessionId)
    return this.db.prepare('SELECT id,vault_root,rel_path,line_start FROM fenix_citations WHERE session_id=? ORDER BY rowid DESC LIMIT 1').get(sessionId)
  }
  citation(id) { const c = this.db.prepare('SELECT * FROM fenix_citations WHERE id=?').get(id); if (!c) throw Error('Unknown citation ' + id); return c }

  // Re-locate a citation after the vault changed. The original record never
  // changes; the current location and status go to `current`.
  verify(id, { vault } = {}) {
    const c = this.citation(id)
    const root = vault ? vaultRoot(vault) : c.vault_root
    const result = relocate(root, c)
    this.tx(() => {
      this.db.prepare('UPDATE fenix_citations SET status=?, current=? WHERE id=?').run(result.status, JSON.stringify(result), id)
      this.event(c.session_id, 'citation.verified', { citation: id, status: result.status, path: result.path ?? null, lines: result.lines ?? null })
    })
    return { citation: c, ...result }
  }
}

function words(s) { return new Set((s.toLowerCase().normalize('NFC').match(/[\p{L}\p{N}]+/gu) || [])) }

function closestPassage(lines, span, excerpt) {
  const best = { score: 0 }
  if (!Number.isSafeInteger(span) || span < 1 || span > lines.length) return best
  const wanted = words(excerpt)
  if (!wanted.size) return best

  // Keep the first maximum. Compare Jaccard scores before rounding for display.
  function consider(line, size, common) {
    const score = common / (size + wanted.size - common)
    if (score > best.score) { best.score = score; best.line = line }
  }
  // There are no overlapping windows for single lines or a whole note.
  if (span === 1 || span === lines.length) {
    const passages = span === 1 ? lines : [lines.join('\n')]
    for (let i = 0; i < passages.length && best.score < 1; i++) {
      const terms = words(passages[i])
      let common = 0
      for (const term of terms) if (wanted.has(term)) common++
      consider(i + 1, terms.size, common)
    }
    return best
  }

  // LF separates tokens. Count each term once per line, then update the
  // window's union and intersection only as terms enter or leave it.
  const counts = new Map(), ring = []
  let common = 0
  for (let i = 0; i < lines.length && best.score < 1; i++) {
    const slot = i % span
    if (i >= span) {
      for (const term of ring[slot]) {
        const n = counts.get(term) - 1
        if (n) counts.set(term, n)
        else {
          counts.delete(term)
          if (wanted.has(term)) common--
        }
      }
    }
    const terms = words(lines[i])
    // Only keep sets that will leave the window before the end of the note.
    ring[slot] = i + span < lines.length ? terms : undefined
    for (const term of terms) {
      const n = counts.get(term) ?? 0
      if (!n && wanted.has(term)) common++
      counts.set(term, n + 1)
    }
    if (i + 1 >= span) consider(i + 2 - span, counts.size, common)
  }
  return best
}

function appendOccurrences(found, text, needle, rel, span) {
  if (!needle) return
  let at = text.indexOf(needle)
  if (at < 0) return
  // Both offsets advance through the normalized string. Count only line
  // breaks strictly before a match, even if it starts with a newline.
  let line = 1, nextBreak
  while (at >= 0) {
    if (at > 0) {
      nextBreak ??= text.indexOf('\n')
      while (nextBreak >= 0 && nextBreak < at) {
        line++
        nextBreak = text.indexOf('\n', nextBreak + 1)
      }
    }
    found.push({ path: rel, lines: [line, line + span - 1] })
    at = text.indexOf(needle, at + 1) // Include overlapping matches.
  }
}

const scanSize = 128 * 1024

function prepareScan(needle) {
  // Decoding invalid UTF-8 can synthesize U+FFFD. Stripping the first BOM
  // matters for a needle starting with BOM. Preserve decoder semantics for
  // those cases, lone UTF-16 surrogates and unusually long legacy excerpts.
  if (needle.length > 4096 || !needle.isWellFormed() || needle.includes('\uFFFD') || needle.startsWith('\uFEFF')) return null
  const key = Buffer.from(needle)
  const pieces = [...new Set(needle.split('\n').filter(Boolean))]
  const required = pieces.sort((a, b) => b.length - a.length).slice(0, 2).map(s => Buffer.from(s))
  return { needle, key, required, scratch: Buffer.allocUnsafe(scanSize + key.length - 1) }
}

// A CR at the end of a read has already contributed its LF. Drop only
// the optional paired LF in the next read. The suffix is already folded.
function foldBlock(bytes, keep, skipLF) {
  let src = keep, dest = keep
  if (skipLF && bytes[src] === 10) src++
  else {
    src = bytes.indexOf(13, src)
    if (src < 0) return bytes
    dest = src
  }
  while (src < bytes.length) {
    const value = bytes[src++]
    if (value === 13) {
      bytes[dest++] = 10
      if (bytes[src] === 10) src++
    } else bytes[dest++] = value
  }
  return bytes.subarray(0, dest)
}

// A new block starts at the first position for which the previous block
// lacked enough bytes. Its starting line excludes any LF in that suffix.
function scanBlock(found, bytes, key, rel, span, line, through) {
  let at = bytes.indexOf(key)
  if (at < 0 && !through) return line
  let lf = bytes.indexOf(10)
  for (;;) {
    const end = at < 0 ? through : at
    while (lf >= 0 && lf < end) {
      line++
      const prev = lf
      lf = bytes.indexOf(10, lf + 1)
      if (lf >= 0 && lf < end && lf - prev <= 32) {
        // Count dense breaks in a single pass.
        for (let i = lf; i < end; i++) line += Number(bytes[i] === 10)
        lf = bytes.indexOf(10, end)
      }
    }
    if (at < 0) return line
    found.push({ path: rel, lines: [line, line + span - 1] })
    at = bytes.indexOf(key, at + 1)
  }
}

function scanNote(found, file, rel, span, scan) {
  const { needle, key, required, scratch } = scan
  const fd = fs.openSync(file, 'r')
  let keep = 0, skipLF = false, line = 1, remaining = Infinity
  try {
    for (;;) {
      const first = remaining === Infinity
      const limit = Math.min(scanSize, remaining)
      let n = 0
      while (n < limit) {
        const got = fs.readSync(fd, scratch, keep + n, limit - n)
        if (!got) break
        n += got
      }
      if (!n) break
      const block = scratch.subarray(0, keep + n)
      if (first) {
        // Bound the walk if another writer keeps appending after this read.
        // Small notes reach EOF without a separate stat call.
        remaining = n < limit ? n : fs.fstatSync(fd).size
        if (n >= remaining) {
          if (required.some(part => !block.includes(part))) return
          const bytes = foldBlock(block, 0, false)
          if (bytes.includes(key)) appendOccurrences(found, decodeNote(bytes), needle, rel, span)
          return
        }
      }
      remaining -= n
      const last = n < limit || remaining <= 0
      const endsCR = block[block.length - 1] === 13
      const bytes = foldBlock(block, keep, skipLF)
      skipLF = endsCR
      const through = last ? 0 : Math.max(0, bytes.length - key.length + 1)
      line = scanBlock(found, bytes, key, rel, span, line, through)
      if (last) break
      keep = bytes.length - through
      bytes.copyWithin(0, through)
    }
  } finally { fs.closeSync(fd) }
}

export function relocate(root, c) {
  const span = c.line_end - c.line_start + 1 + (c.excerpt.match(/\r(?!\n)/g)?.length ?? 0)
  const full = path.join(root, c.rel_path)
  // Old desktop versions could record a blank selection. An empty string
  // matches every offset, including repeated searches past the end of text.
  if (!c.excerpt.trim()) {
    const present = fs.existsSync(full)
    return { status: present ? 'changed' : 'missing', path: present ? c.rel_path : null, lines: null,
      note: 'The saved citation is blank. Select a passage containing text.' }
  }
  if (fs.existsSync(full)) {
    const bytes = fs.readFileSync(full)
    const unchanged = sha256(bytes) === c.file_sha256
    // Older clients counted only LF. A matching byte hash can still refer
    // to the wrong visual line in a note with standalone CR separators.
    if (unchanged && !hasLoneCR(bytes)) return { status: 'ok', path: c.rel_path, lines: [c.line_start, c.line_end], note: 'unchanged file' }
    // The digest above refers to the original bytes. Only the legacy
    // unchanged-file check needs the original line separators afterward.
    const raw = unchanged ? decodeNote(bytes) : null
    const text = unchanged ? normalized(raw) : decodeNote(foldBlock(bytes, 0, false))
    if (unchanged) {
      const saved = normalized(c.excerpt)
      if (text.split('\n').slice(c.line_start - 1, c.line_end).join('\n') === saved) {
        return { status: 'ok', path: c.rel_path, lines: [c.line_start, c.line_end], note: 'unchanged file' }
      }
      const old = raw.split(/\r?\n/)
      if (normalized(old.slice(c.line_start - 1, c.line_end).join('\n')) === saved) {
        const start = c.line_start + (old.slice(0, c.line_start - 1).join('\n').match(/\r/g)?.length ?? 0)
        return { status: 'shifted', path: c.rel_path, lines: [start, start + span - 1], note: 'original excerpt located using editor line endings' }
      }
    }
    const hits = []
    appendOccurrences(hits, text, normalized(c.excerpt), c.rel_path, span)
    if (hits.length === 1) {
      const hit = hits[0]
      return { status: hit.lines[0] === c.line_start ? 'ok' : 'shifted', ...hit, note: 'excerpt found unchanged in the edited note' }
    }
    if (hits.length > 1) return { status: 'ambiguous', path: c.rel_path, candidates: hits, note: 'excerpt occurs ' + hits.length + ' times' }
    const lines = text.split('\n')
    const best = closestPassage(lines, span, c.excerpt)
    if (best.score >= 0.5) {
      // Similarity ignores whitespace. Open the first meaningful line so
      // a citation sent back from the desktop contains part of the match.
      let first = best.line
      const last = first + span - 1
      while (first < last && !lines[first - 1].trim()) first++
      return { status: 'changed', path: c.rel_path, lines: [first, last], similarity: Math.round(best.score * 100) / 100,
        excerptNow: lines.slice(first - 1, last).join('\n'), note: 'passage edited; closest match shown, original kept in the citation' }
    }
    return { status: 'changed', path: c.rel_path, lines: null, similarity: Math.round(best.score * 100) / 100, note: 'passage no longer found in the note' }
  }
  // Missing at the recorded path: look for the exact excerpt elsewhere.
  const found = [], needle = normalized(c.excerpt)
  const scan = prepareScan(needle)
  for (const rel of listNotes(root)) {
    if (scan) scanNote(found, path.join(root, rel), rel, span, scan)
    else appendOccurrences(found, normalized(decodeNote(fs.readFileSync(path.join(root, rel)))), needle, rel, span)
    if (found.length > 5) break
  }
  if (found.length === 1) return { status: 'moved', ...found[0], note: 'note moved or renamed; excerpt found unchanged' }
  if (found.length > 1) return { status: 'ambiguous', candidates: found, note: 'the excerpt exists in several notes' }
  return { status: 'missing', path: null, lines: null, note: 'note and excerpt not found in the vault' }
}
