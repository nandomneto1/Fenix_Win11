import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { inside } from './files.mjs'

const sessionTable = 'CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, repo TEXT NOT NULL, document TEXT NOT NULL)'
const sqliteOptions = {timeout: 5000}
const readSchema = 'SELECT name FROM sqlite_schema LIMIT 1'
const SQLITE_READONLY_ROLLBACK = 776

export function stateDir() {
  return path.resolve(process.env.ISSUEWORK_HOME || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Fenix_Win11'))
}

function resolvePotential(dir) {
  if (fs.existsSync(dir)) return fs.realpathSync.native(dir)
  return path.join(resolvePotential(path.dirname(dir)), path.basename(dir))
}

export function openSessionReader(file, recoverJournal) {
  const options = {...sqliteOptions, readOnly: true}
  const reader = new DatabaseSync(file, options)
  if (!recoverJournal) return reader
  try {
    reader.prepare(readSchema).get()
    return reader
  } catch (error) {
    reader.close()
    if (error.code !== 'ERR_SQLITE_ERROR' || error.errcode !== SQLITE_READONLY_ROLLBACK) throw error
  }

  // Let SQLite roll back the interrupted transaction, then reopen read-only.
  const recovery = new DatabaseSync(file, sqliteOptions)
  try { recovery.prepare(readSchema).get() }
  finally { recovery.close() }
  return new DatabaseSync(file, options)
}

export function checkLocation(repo) {
  const dir = resolvePotential(stateDir())
  if (inside(repo, dir) || inside(dir, repo)) throw Error('Session storage must be separate from the repository')
}

export class Store {
  constructor({readOnly = false, allowEmpty = false, recoverJournal = false} = {}) {
    const dir = stateDir()
    const file = path.join(dir, 'sessions.sqlite')
    if (readOnly) {
      const stat = fs.statSync(file, {throwIfNoEntry: false})
      // The first writer creates an empty file before SQLite initializes it.
      const empty = !stat || (stat.isFile() && stat.size === 0)
      if (!empty) {
        this.db = openSessionReader(file, recoverJournal)
      } else {
        if (!allowEmpty) throw Error('No Issuework session database in this state directory')
        this.db = new DatabaseSync(':memory:')
        this.db.exec(sessionTable)
      }
      return
    }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (!fs.existsSync(file)) fs.closeSync(fs.openSync(file, 'a', 0o600))
    this.db = new DatabaseSync(file, sqliteOptions)
    this.db.exec('PRAGMA synchronous=FULL; ' + sessionTable)
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  get(id) {
    const row = this.db.prepare('SELECT document FROM sessions WHERE id=?').get(id)
    if (!row) throw Error('Unknown session ' + id)
    const s = JSON.parse(row.document)
    if (s.version !== 1) throw Error('Unsupported session version')
    return s
  }

  save(s) {
    this.db.prepare('INSERT INTO sessions VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET document=excluded.document')
      .run(s.id, s.repo, JSON.stringify(s))
  }

  // This read-only view lets the editor flag one damaged record while
  // still listing its neighbours. Ordinary CLI list and search keep their
  // original validation, filters and full text.
  pickerRows() {
    return this.db.prepare(`
      SELECT id, repo,
        CASE WHEN json_valid(document) THEN json_extract(document, '$.phase') END AS phase,
        CASE WHEN json_valid(document) THEN json_extract(document, '$.issue') END AS issue
      FROM sessions ORDER BY rowid DESC
    `).iterate()
  }

  list({repo, directoryId, phase, query, limit = -1} = {}) {
    const filters = []
    const parameters = []
    if (repo !== undefined) {
      filters.push('repo = ?')
      parameters.push(repo)
    }
    if (directoryId !== undefined) {
      filters.push("json_extract(document, '$.directoryId') = ?")
      parameters.push(directoryId)
    }
    if (phase !== undefined) {
      filters.push("json_extract(document, '$.phase') = ?")
      parameters.push(phase)
    }
    if (query !== undefined) {
      const needle = new RegExp(RegExp.escape(query.normalize('NFC')), 'iu')
      this.db.function('issuework_matches', {deterministic: true},
        value => typeof value === 'string' && needle.test(value.normalize('NFC')) ? 1 : 0)
      filters.push(`(
        issuework_matches(id)
        OR issuework_matches(json_extract(document, '$.issue'))
        OR EXISTS (
          SELECT 1 FROM json_each(document, '$.files') AS file
          WHERE issuework_matches(json_extract(file.value, '$.path'))
        )
      )`)
    }
    const where = filters.length ? 'WHERE ' + filters.join(' AND ') : ''
    return this.db.prepare(`
      SELECT id, repo, json_extract(document, '$.phase') AS phase, json_extract(document, '$.issue') AS issue
      FROM sessions
      ${where}
      ORDER BY rowid DESC LIMIT ?
    `).all(...parameters, limit)
  }

  checkPending(s) {
    const row = this.db.prepare("SELECT id FROM sessions WHERE repo=? AND id!=? AND json_extract(document,'$.phase') IN ('applying','reverting')").get(s.repo,s.id)
    if (row) throw Error('Recover pending session first: ' + row.id)
  }

  close() { this.db.close() }
}
