import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { Fenix, ACTIONS, searchVault, vaultIndexPath, FENIX_SCHEMA } from './fenix.mjs'
import { gitRoot, present } from './files.mjs'
import { stateDir } from './store.mjs'
import { brainExecutable } from './desktop.mjs'

export const FENIX_COMMANDS = ['vault', 'cite', 'citations', 'history', 'permissions', 'open', 'doctor', 'projects']

export const fenixHelp = `FenixCLI — vault, citations and permissions

  issuework vault search <text> [--index auto|vault|local] [--vault <folder>] [--limit <n>] [--json]
  issuework cite <session> --query <text> [--index auto|vault|local] [--pick <n>] [--vault <folder>] [--json]
  issuework cite <session> --path <note.md> --line <n> [--line-end <m>] [--vault <folder>]
  issuework citations <session> [--citation <id>] [--verify] [--json]
  issuework history <session> [--json]
  issuework open <session> [--citation <id>] [--dry-run]
  issuework permissions [list] [--repo <root>] [--log] [--json]
  issuework permissions allow|ask|deny|revoke <action> [--repo <root>] [--note <text>]
  issuework projects [--json]
  issuework doctor [--index auto|vault|local] [--json]

The vault is only read. Citations, history and permissions live in
ISSUEWORK_HOME/sessions.sqlite (default %LOCALAPPDATA%/Fenix_Win11).
Set FENIX_VAULT to skip --vault. Actions: ${Object.keys(ACTIONS).join(', ')}.`

const opts = {
  vault: { type: 'string' }, limit: { type: 'string' }, json: { type: 'boolean' }, query: { type: 'string' },
  pick: { type: 'string' }, path: { type: 'string' }, line: { type: 'string' }, 'line-end': { type: 'string' },
  verify: { type: 'boolean' }, citation: { type: 'string' }, 'dry-run': { type: 'boolean' }, repo: { type: 'string' },
  log: { type: 'boolean' }, note: { type: 'string' }, 'idem-key': { type: 'string' }, help: { type: 'boolean' }
}
const int = (v, name, d) => { if (v === undefined) return d; if (!/^[1-9]\d*$/.test(v)) throw Error('Use a positive integer for --' + name); return Number(v) }
const dbFile = () => path.join(stateDir(), 'sessions.sqlite')
const out = (values, data, text) => console.log(values.json ? JSON.stringify(data, null, 2) : present(text(data)))

function fmtCitation(c) {
  const cur = c.current ? JSON.parse(c.current) : null
  return `${c.id}  [${c.status}]  ${c.rel_path}:${c.line_start}-${c.line_end}` +
    (c.atlas_node_id ? `\n  Atlas: ${c.atlas_label} (${c.atlas_node_id})${c.atlas_community ? ' · ' + c.atlas_community : ''}` : '\n  Atlas: no node for this note') +
    `\n  Vault: ${c.vault_root}` + (c.query ? `\n  Query: ${c.query}` : '') +
    `\n  > ${c.excerpt.split('\n').join('\n  > ')}` + (cur && cur.status !== 'ok' ? `\n  Now: ${cur.status} ${cur.path ?? ''}${cur.lines ? ':' + cur.lines.join('-') : ''} — ${cur.note}` : '')
}

export async function fenixCommand(command, args) {
  const options = ['vault', 'cite', 'doctor'].includes(command) ? { ...opts, index: { type: 'string' } } : opts
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true, strict: true })
  if (values.help) return console.log(fenixHelp)
  if (command === 'vault') {
    if (positionals[0] !== 'search' || positionals.length < 2) throw Error('Use: issuework vault search <text> [--vault <folder>]')
    const r = searchVault(values.vault, positionals.slice(1).join(' '), { index: values.index, limit: int(values.limit, 'limit', 5) })
    return out(values, r, r => `Vault ${r.root}\nSource ${r.source}\n` + (r.results.length ? r.results.map(x => `${x.rank}. ${x.path}:${x.line}  (${x.section || x.title})  bm25 ${x.score}\n   ${x.snippet.replace(/\s+/g, ' ').slice(0, 160)}`).join('\n') : 'No passages matched'))
  }
  if (command === 'doctor') return doctor(values)
  const fx = Fenix.open(dbFile(), { client: process.env.ISSUEWORK_CLIENT === 'ia-brain' ? 'ia-brain' : 'cli' })
  try {
    if (command === 'projects') {
      const rows = fx.db.prepare("SELECT repo, count(*) AS sessions, max(json_extract(document,'$.history[#-1].time')) AS last FROM sessions GROUP BY repo ORDER BY last DESC").all()
      return out(values, rows, rs => rs.length ? rs.map(r => `${r.repo}  ${r.sessions} session(s)  last ${r.last ?? '-'}`).join('\n') : 'No projects yet')
    }
    if (command === 'permissions') {
      const [verb = 'list', action] = positionals
      const repo = gitRoot(values.repo ?? '.')
      if (verb === 'list') {
        const data = { project: repo, permissions: fx.permissions(repo), log: values.log ? fx.permissionLog(repo) : undefined }
        return out(values, data, d => `Project ${d.project}\n` + d.permissions.map(p => `  ${p.action.padEnd(24)} ${p.mode}${p.explicit ? '' : ' (default)'}`).join('\n') +
          (d.log ? '\nDecisions:\n' + (d.log.map(l => `  ${l.at} ${l.client} ${l.action}: ${l.previous} -> ${l.mode}${l.note ? ' — ' + l.note : ''}`).join('\n') || '  none') : ''))
      }
      if (!['allow', 'ask', 'deny', 'revoke'].includes(verb) || !action) throw Error('Use: issuework permissions allow|ask|deny|revoke <action>')
      const p = fx.setPermission(repo, action, verb === 'revoke' ? null : verb, values.note)
      return out(values, p, p => `${p.action} is now ${p.mode}${p.explicit ? '' : ' (default)'} for ${p.project}`)
    }
    const id = positionals[0]
    if (!id) throw Error('Supply a session ID. Find one with issuework list')
    if (command === 'cite') {
      const c = fx.cite(id, { vault: values.vault, query: values.query, index: values.index, pick: int(values.pick, 'pick', 1), path: values.path,
        line: values.line === undefined ? undefined : int(values.line, 'line'), lineEnd: values['line-end'] === undefined ? undefined : int(values['line-end'], 'line-end'), idemKey: values['idem-key'] })
      return out(values, c, c => (c.repeated ? 'Citation already recorded (no duplicate written)\n' : 'Citation recorded\n') + fmtCitation(c) + `\n\nOpen it in AI Brain: issuework open ${id} --citation ${c.id}`)
    }
    if (command === 'citations') {
      let list = selectedCitations(fx, id, values.citation)
      if (values.verify) list = list.map(c => { fx.verify(c.id); return fx.citation(c.id) })
      return out(values, list, l => l.length ? l.map(fmtCitation).join('\n\n') : 'No citations in this session')
    }
    if (command === 'history') {
      const h = fx.history(id)
      return out(values, h, h => `Session ${h.session.id}  phase ${h.session.phase}${h.session.receiptPending ? ' (approval pending — approve only with the receipt)' : ''}\nProject ${h.session.repo}\n` +
        h.events.map(e => `  ${e.at}  ${e.client.padEnd(9)} ${e.kind}${e.payload.event ? ': ' + e.payload.event : ' ' + JSON.stringify(e.payload)}`).join('\n'))
    }
    if (command === 'open') {
      const s = fx.session(id)
      fx.require(s.repo, 'desktop.open')
      const cit = selectedCitations(fx, id, values.citation).at(-1)
      const argv = cit ? ['--vault', cit.vault_root, '--open=' + cit.rel_path] :
        (process.env.FENIX_VAULT ? ['--vault', process.env.FENIX_VAULT] : [])
      const app = values['dry-run'] ? process.env.IA_BRAIN_BIN || '.\\ia-brain.cmd' : brainExecutable()
      const env = { ...process.env, ISSUEWORK_HOME: stateDir() }
      if (values['dry-run']) {
        return out(values, { command: [app, ...argv], ISSUEWORK_HOME: stateDir() }, d => 'Run in PowerShell:\n  & ' + d.command.map(a => "'" + a.replaceAll("'", "''") + "'").join(' '))
      }
      fx.event(id, 'desktop.launch', { citation: cit?.id ?? null })
      const child = spawn(app, argv, { env, detached: true, stdio: 'ignore' })
      child.on('error', e => { console.error('issuework: cannot start AI Brain (' + e.message + '). Set IA_BRAIN_BIN to the desktop executable.'); process.exitCode = 1 })
      child.unref()
      return console.log('AI Brain opened for session ' + id + (cit ? ' with ' + cit.rel_path : ''))
    }
  } finally { fx.db.close() }
}

function selectedCitations(fx, sessionId, citationId) {
  if (!citationId) return fx.citations(sessionId)
  const citation = fx.citation(citationId)
  if (citation.session_id !== sessionId) throw Error('That citation belongs to another session')
  return [citation]
}

function checkSessionStore(home) {
  const file = path.join(home, 'sessions.sqlite')
  try {
    // A first run may need to create several missing directories.
    let parent = home
    while (!fs.lstatSync(parent, { throwIfNoEntry: false })) parent = path.dirname(parent)
    if (!fs.statSync(parent).isDirectory()) throw Error('Expected a directory: ' + parent)
    fs.accessSync(parent, fs.constants.W_OK | fs.constants.X_OK)
    if (fs.lstatSync(file, { throwIfNoEntry: false })) {
      if (!fs.statSync(file).isFile()) throw Error('Expected a regular database file: ' + file)
      fs.accessSync(file, fs.constants.R_OK | fs.constants.W_OK)
    }
    return {
      ok: true,
      detail: file + (parent === home ? '' : ' (created on first session)')
    }
  } catch (error) {
    return { ok: false, detail: error.message, hint: 'Use a writable session directory (ISSUEWORK_HOME) and database.' }
  }
}

function doctor(values) {
  const checks = []
  const add = (name, ok, detail, hint) => checks.push({ name, ok, detail, hint })
  const major = Number(process.versions.node.split('.')[0])
  add('Node.js', major >= 26, process.version, 'Install Node.js 26 or newer for Windows')
  const git = spawnSync('git', ['--version'], { encoding: 'utf8' })
  add('Git', git.status === 0, (git.stdout || git.error?.message || '').trim(), 'Install Git for Windows and add it to PATH')
  let sqliteOk = false, fts = false
  try { const { DatabaseSync } = process.getBuiltinModule('node:sqlite'); const d = new DatabaseSync(':memory:'); d.exec("CREATE VIRTUAL TABLE t USING fts5(x)"); fts = true; sqliteOk = true; d.close() } catch {}
  add('SQLite + FTS5 (node:sqlite)', sqliteOk && fts, fts ? 'available' : 'missing', 'Use the official Node.js 26 build')
  const home = stateDir()
  const store = checkSessionStore(home)
  add('Session store', store.ok, store.detail, store.hint)
  if (store.ok && fs.existsSync(path.join(home, 'sessions.sqlite'))) {
    try { const fx = Fenix.open(path.join(home, 'sessions.sqlite')); const n = fx.db.prepare('SELECT count(*) AS n FROM sessions').get().n; const c = fx.db.prepare('SELECT count(*) AS n FROM fenix_citations').get().n; fx.db.close(); add('FenixCLI schema', true, 'v' + FENIX_SCHEMA + ', ' + n + ' session(s), ' + c + ' citation(s)') }
    catch (e) { add('FenixCLI schema', false, e.message, 'Back up the store, then run issuework doctor again') }
  }
  const vault = values.vault || process.env.FENIX_VAULT
  if (vault) {
    const g = path.join(vault, 'graphify-out', 'graph.json')
    add('Vault', fs.existsSync(vault), vault)
    try {
      const idx = vaultIndexPath(fs.realpathSync.native(vault), values.index)
      add('Vault index (BM25)', true, idx ? path.join(vault, idx) : 'absent: notes will be scanned in memory')
    } catch (error) {
      add('Vault index (BM25)', false, error.message)
    }
    add('Atlas graph', fs.existsSync(g), fs.existsSync(g) ? g : 'absent: citations will have no Atlas node')
  } else add('Vault', true, 'not configured (set FENIX_VAULT or pass --vault)')
  add('llama.cpp', true, 'Optional local service; set NMN_LLAMA_KEY_FILE if it requires a key')
  add('Remote providers', true, 'DeepSeek ' + (process.env.DEEPSEEK_API_KEY ? 'key in environment' : 'no key') + ' · Grok ' + (process.env.XAI_API_KEY ? 'key in environment' : 'no key') + ' · both need --provider and permission provider.remote')
  const data = { ok: checks.every(c => c.ok), checks }
  console.log(values.json ? JSON.stringify(data, null, 2) : checks.map(c => `${c.ok ? 'OK  ' : 'FAIL'} ${c.name}: ${c.detail}${!c.ok && c.hint ? '\n     -> ' + c.hint : ''}`).join('\n'))
  if (!data.ok) process.exitCode = 1
}
function canRead(f) { try { fs.accessSync(f, fs.constants.R_OK); return true } catch { return false } }
