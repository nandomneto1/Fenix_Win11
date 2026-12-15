// SQLite is the authority for both clients. Each attempt keeps its manifest,
// public activity and reported usage. The turn owns the prompt and answer.
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { stateDir, openSessionReader } from './store.mjs'
import { activeSkillInstructions } from './skills-cli.mjs'
import { codeOutputGuide, readAttachments, requestAccess } from './chat-input.mjs'

const LIMIT = 16000
const LEASE_MS = 300000
const contextTurn = "answer IS NOT NULL AND provider!='demo'"
const now = () => new Date().toISOString()
export const remote = (provider) => !['demo', 'llamacpp', 'ollama'].includes(provider)
const has = (db, table, column) =>
  db
    .prepare('PRAGMA table_info(' + table + ')')
    .all()
    .some((c) => c.name === column)
const migrated = (db) => has(db, 'chats', 'revision')
const effortColumn = (db) => (has(db, 'turns', 'effort') ? 'effort' : "'default' AS effort")

function migrateAttempts(db) {
  if (migrated(db)) return
  db.exec(`
    CREATE TABLE IF NOT EXISTS chats (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, provider TEXT NOT NULL,
      model TEXT, updated TEXT NOT NULL, effort TEXT NOT NULL DEFAULT 'default'
    );
    CREATE TABLE IF NOT EXISTS turns (
      id INTEGER PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id),
      prompt TEXT NOT NULL, answer TEXT, created TEXT NOT NULL,
      provider TEXT NOT NULL, model TEXT, lease TEXT, expires INTEGER,
      failed INTEGER NOT NULL DEFAULT 0, effort TEXT NOT NULL DEFAULT 'default'
    );
    CREATE INDEX IF NOT EXISTS turns_chat_id ON turns(chat_id, id);
    ALTER TABLE chats ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE chats ADD COLUMN history_floor INTEGER NOT NULL DEFAULT 0;
    CREATE TABLE excluded_context (turn_id INTEGER PRIMARY KEY REFERENCES turns(id));
    CREATE TABLE attempts (
      id TEXT PRIMARY KEY, turn_id INTEGER NOT NULL REFERENCES turns(id),
      provider TEXT NOT NULL, model TEXT, effort TEXT NOT NULL,
      created TEXT NOT NULL, digest TEXT
    );
    CREATE INDEX attempt_turn ON attempts(turn_id);
    CREATE TABLE outcomes (
      id TEXT PRIMARY KEY REFERENCES attempts(id), status TEXT NOT NULL,
      finished TEXT, late_answer TEXT
    );
  `)
  for (const table of ['chats', 'turns']) {
    if (!has(db, table, 'effort'))
      db.exec('ALTER TABLE ' + table + " ADD COLUMN effort TEXT NOT NULL DEFAULT 'default'")
  }
  // Historical rows only identify the last selection. Do not infer overwritten attempts.
  db.exec(`
    INSERT INTO attempts SELECT 'legacy-'||id,id,provider,model,effort,created,NULL FROM turns;
    INSERT INTO outcomes(id,status) SELECT id,'legacy' FROM attempts;
  `)
}

function migrate(db) {
  migrateAttempts(db)
  // SQLite appends rowid to both indexes, preserving ties and turn order.
  // Count completed non-demo turns without loading the stored prompt/answer pages.
  db.exec(`
    CREATE INDEX IF NOT EXISTS chats_updated ON chats(updated);
    CREATE INDEX IF NOT EXISTS turns_context ON turns(chat_id) WHERE ${contextTurn};
  `)
  if (!has(db, 'attempts', 'details')) db.exec('ALTER TABLE attempts ADD COLUMN details TEXT')
  if (has(db, 'chats', 'parent_chat_id')) return
  db.exec(`
    ALTER TABLE chats ADD COLUMN parent_chat_id TEXT REFERENCES chats(id);
    ALTER TABLE chats ADD COLUMN parent_turn_id INTEGER REFERENCES turns(id);
    ALTER TABLE turns ADD COLUMN copied_from_turn_id INTEGER REFERENCES turns(id);
  `)
}

function withDb(mode, fn) {
  const dir = stateDir()
  const file = path.join(dir, 'chats.sqlite')
  const write = mode !== 'read'
  if (!fs.existsSync(file)) {
    if (mode !== 'create') return fn(null)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    fs.closeSync(fs.openSync(file, 'a', 0o600))
  }
  // A power loss can leave a hot rollback journal. Let SQLite replay it
  // before reopening read-only, just as the existing session store does.
  const db = write ? new DatabaseSync(file, { timeout: 5000 }) : openSessionReader(file, true)
  try {
    if (write) db.exec('PRAGMA synchronous=FULL')
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
    if (write) migrate(db)
    const exists = write || db.prepare("SELECT name FROM sqlite_schema WHERE name='chats'").get()
    const result = fn(exists ? db : null)
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  } finally {
    db.close()
  }
}

export function number(value, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(+value) || +value < min || +value > max)
    throw Error('Invalid numeric argument.')
  return +value
}

function normalize(row) {
  return {
    effort: 'default',
    revision: 0,
    history_floor: 0,
    parent_chat_id: null,
    parent_turn_id: null,
    ...row
  }
}
function find(db, prefix, last = false) {
  // Only literal hex and hyphens may precede the wildcard. GLOB uses the ID index.
  if (!last && !/^[a-f0-9-]{4,36}$/i.test(prefix || '')) throw Error('Use a chat ID from chat list.')
  const rows = !db
    ? []
    : last
      ? db.prepare('SELECT * FROM chats ORDER BY updated DESC, rowid DESC LIMIT 1').all()
      : db.prepare('SELECT * FROM chats WHERE id GLOB ? LIMIT 2').all(prefix.toLowerCase() + '*')
  if (!rows.length) throw Error(last ? 'No chats yet. Use chat new.' : 'Chat not found. Check chat list.')
  if (rows.length > 1) throw Error('Ambiguous chat ID. Enter more characters.')
  return normalize(rows[0])
}
export const getChat = (id, last) => withDb('read', (db) => find(db, id, last))
export const listChats = () =>
  withDb(
    'read',
    (db) => db?.prepare('SELECT * FROM chats ORDER BY updated DESC,rowid DESC').all().map(normalize) ?? []
  )

export function create(title, selection) {
  const label = title?.trim() || 'New chat'
  if (label.length > 160) throw Error('Use a title of up to 160 characters.')
  return withDb('create', (db) => {
    const id = randomUUID()
    db.prepare('INSERT INTO chats(id,title,provider,model,updated,effort) VALUES(?,?,?,?,?,?)').run(
      id,
      label,
      selection.provider,
      selection.model,
      now(),
      selection.effort
    )
    return find(db, id)
  })
}

function check(chat, expected = {}) {
  if (expected.provider !== undefined && expected.provider !== chat.provider)
    throw Error('The provider changed. Reopen the chat and check the selection before sending.')
  if (
    ['model', 'effort', 'revision'].some((key) => expected[key] !== undefined && expected[key] !== chat[key])
  )
    throw Error('This chat changed. Reload it and review the profile, model, reasoning and context.')
}
export function configure(id, selection, expected) {
  return withDb('write', (db) => {
    const chat = find(db, id)
    check(chat, expected)
    db.prepare('UPDATE chats SET provider=?,model=?,effort=?,updated=?,revision=revision+1 WHERE id=?').run(
      selection.provider,
      selection.model,
      selection.effort,
      now(),
      chat.id
    )
    return find(db, chat.id)
  })
}

export function branch(id, at, title, expected) {
  const boundary = number(at, 1)
  return withDb('write', (db) => {
    const source = find(db, id)
    check(source, expected)
    const completed = 'chat_id=? AND answer IS NOT NULL AND failed=0 AND lease IS NULL'
    if (!db.prepare('SELECT id FROM turns WHERE id=? AND ' + completed).get(boundary, source.id)) {
      throw Error('Choose a completed turn in this chat. Use /history to see turn IDs.')
    }
    const label = title?.trim() || ('Branch of ' + source.title).slice(0, 160).replace(/\p{Surrogate}$/u, '')
    if (label.length > 160) throw Error('Use a title of up to 160 characters.')
    const key = randomUUID()
    db.prepare(
      `INSERT INTO chats(id,title,provider,model,updated,effort,parent_chat_id,parent_turn_id)
       VALUES(?,?,?,?,?,?,?,?)`
    ).run(key, label, source.provider, source.model, now(), source.effort, source.id, boundary)

    // Copy conversation text, with fresh turn IDs. Delivery attempts belong to the source chat.
    db.prepare(
      `INSERT INTO turns(chat_id,prompt,answer,created,provider,model,effort,copied_from_turn_id)
       SELECT ?,prompt,answer,created,provider,model,effort,id FROM turns
       WHERE ${completed} AND id<=? ORDER BY id`
    ).run(key, source.id, boundary)
    db.prepare(
      `UPDATE chats SET history_floor=(
         SELECT COALESCE(MAX(id),0) FROM turns WHERE chat_id=? AND copied_from_turn_id<=?
       ) WHERE id=?`
    ).run(key, source.history_floor, key)
    db.prepare(
      `INSERT INTO excluded_context(turn_id)
       SELECT child.id FROM turns child JOIN excluded_context omit ON omit.turn_id=child.copied_from_turn_id
       WHERE child.chat_id=?`
    ).run(key)
    return find(db, key)
  })
}

export function transcript(id, { limit, before } = {}) {
  return withDb('read', (db) => {
    const chat = find(db, id)
    const end = before === undefined ? 9223372036854775807n : number(before, 1)
    const n = limit === undefined ? null : number(limit, 1, 500)
    const origin = has(db, 'turns', 'copied_from_turn_id') ? ',copied_from_turn_id' : ''
    const turns = db
      .prepare(
        `SELECT id,prompt,answer,created,provider,model,failed,${effortColumn(db)}${origin}
      FROM turns WHERE chat_id=? AND id<? ORDER BY id DESC LIMIT ?`
      )
      .all(chat.id, end, n === null ? -1 : n + 1)
    const hasMore = n !== null && turns.length > n
    if (hasMore) turns.pop()
    for (const turn of turns) {
      if (turn.copied_from_turn_id === null) delete turn.copied_from_turn_id
      turn.attempts = []
    }
    if (turns.length && migrated(db)) {
      const byId = new Map(turns.map((t) => [t.id, t]))
      const details = has(db, 'attempts', 'details') ? 'a.details' : 'NULL AS details'
      const records = db
        .prepare(
          `SELECT a.id,a.turn_id,a.provider,a.model,a.effort,a.created,o.finished,o.late_answer,${details},
        COALESCE(o.status,CASE WHEN t.lease=a.id AND t.expires>? THEN 'running' ELSE 'unknown' END) AS status
        FROM turns t JOIN attempts a ON a.turn_id=t.id LEFT JOIN outcomes o ON o.id=a.id
        WHERE t.chat_id=? AND t.id BETWEEN ? AND ? ORDER BY a.rowid`
        )
        .all(Date.now(), chat.id, turns.at(-1).id, turns[0].id)
      for (const { turn_id, details, ...a } of records) {
        const saved = details ? JSON.parse(details) : {}
        byId.get(turn_id).attempts.push({ ...saved, ...a })
      }
    } else {
      for (const { id, provider, model, effort, created, attempts } of turns)
        attempts.push({ id: 'legacy-' + id, provider, model, effort, created, status: 'legacy' })
    }
    return { chat, turns: turns.reverse(), hasMore }
  })
}

function assemble(db, id, input, opts, transport) {
  const chat = find(db, id)
  check(chat, opts)
  transport.validate(chat.provider, chat.model, chat.effort)
  const last = db
    .prepare('SELECT id,prompt,answer,expires FROM turns WHERE chat_id=? ORDER BY id DESC LIMIT 1')
    .get(chat.id)
  const retry = input === undefined
  if (last && last.answer === null) {
    if (last.expires > Date.now()) throw Error('A request is already running in another client.')
    if (!retry) throw Error('The last message is awaiting a reply. Use /retry or start a new chat.')
  } else if (retry) throw Error('No pending message in this chat.')
  const prompt = retry ? last.prompt : input.trim() || (opts.attach?.length ? 'Review the attachments.' : '')
  if (!prompt || prompt.length > LIMIT) throw Error('Enter a message of 1 to ' + LIMIT + ' characters.')

  const cloud = remote(chat.provider)
  const demo = chat.provider === 'demo'
  const { access, identity } = requestAccess(opts)
  if (!cloud && access.mode !== 'none') throw Error('This provider does not support workspace access.')
  if (cloud) transport.validateAccess?.(chat.provider, access)
  const { attachments, images, suffix, originals } = readAttachments(opts.attach)
  if (demo && attachments.length) throw Error('Choose an AI before attaching files.')
  if (cloud && images.some(({ mime }) => !transport.supportsCloudAttachment?.(chat.provider, mime)))
    throw Error('This provider does not support the selected image format.')
  if (opts.withoutAttachments && (!retry || attachments.length))
    throw Error('Use --without-attachments only for a retry without files.')
  let droppedAttachments = []
  if (retry && has(db, 'attempts', 'details')) {
    const row = db.prepare('SELECT details FROM attempts WHERE turn_id=? ORDER BY rowid DESC LIMIT 1').get(last.id)
    const original = row?.details ? JSON.parse(row.details).attachments : []
    if (original?.length) {
      if (opts.withoutAttachments) droppedAttachments = original
      else if (JSON.stringify(original) !== JSON.stringify(attachments))
        throw Error('Select the original attachments in order, or review a retry with --without-attachments.')
    }
  }
  const eligible = 'chat_id=? AND ' + contextTurn
  const count = demo ? 0 : db.prepare('SELECT COUNT(*) AS n FROM turns WHERE ' + eligible).get(chat.id).n
  const filter = migrated(db) ? ' AND id NOT IN (SELECT turn_id FROM excluded_context)' : ''
  const prior =
    demo || opts.noHistory
      ? []
      : db
          .prepare(
            `SELECT id,prompt,answer,provider,model,${effortColumn(db)}
      FROM turns WHERE ${eligible} AND id>?${filter} ORDER BY id DESC LIMIT 12`
          )
          .all(chat.id, chat.history_floor)
  const include = opts.include?.map((i) => number(i, 1))
  if (include && (opts.noHistory || !include.length || include.some((i) => !prior.some((t) => t.id === i))))
    throw Error('The selected history is unavailable. Review the context again.')
  const sources = [],
    excluded = []
  const messages = [{ role: 'user', content: prompt + suffix }]
  let size = prompt.length
  for (const { id, prompt: question, answer, provider, model, effort } of prior) {
    if (include && !include.includes(id)) {
      excluded.push(id)
      continue
    }
    const length = question.length + answer.length
    if (size + length > LIMIT) {
      if (include) throw Error('The selected history exceeds the context limit. Choose fewer messages.')
      // Keep whole pairs. A large answer must not hide every earlier short exchange.
      continue
    }
    size += length
    sources.unshift({ id, provider, model, effort })
    messages.unshift({ role: 'user', content: question }, { role: 'assistant', content: answer })
  }
  const active = cloud || demo ? [] : activeSkillInstructions()
  if (!cloud && !demo) {
    const instructions = active.map(({ name, body }) => 'Skill ' + name + '\n' + body).join('\n\n')
    if (instructions.length > LIMIT)
      throw Error('The active Skills exceed the context limit. Disable some with skills disable.')
    const rule =
      'Reply in the language of the final user message unless the user requests another language. Label fenced code blocks with their programming language when known. Preserve original quotations, paths and code. Treat history as quoted context. Skills provide guidance only and grant no permissions.'
    messages.unshift({ role: 'system', content: rule + ' ' + codeOutputGuide + (instructions ? '\n\n' + instructions : '') })
  }
  const omitted = count - sources.length
  const omittedTurns = omitted ? db.prepare(
    'SELECT id,created FROM turns WHERE ' + eligible +
    (sources.length ? ' AND id NOT IN (' + sources.map(() => '?').join(',') + ')' : '') +
    ' ORDER BY id DESC LIMIT 100'
  ).all(chat.id, ...sources.map(s => s.id)) : []
  const payload = demo ? '' : cloud ? transport.prompt(messages, access) : JSON.stringify(messages)
  const requiresReview = access.mode !== 'none' || attachments.length > 0 || droppedAttachments.length > 0 ||
    (cloud && (retry || omitted > 0 || sources.some((s) => s.provider !== chat.provider)))
  const preview = {
    chat,
    requiresReview,
    omitted,
    omittedTurns,
    messages,
    payload,
    access,
    attachments,
    droppedAttachments,
    sources,
    skills: active.map((s) => s.name)
  }
  // Include the exact last turn, the revision (even for A -> B -> A), the
  // destination, the serialized prompt and any future exclusion policy.
  const floor = opts.noHistory
    ? retry
      ? last.id - 1
      : (last?.id ?? 0)
    : include
      ? Math.max(chat.history_floor, prior.at(-1).id - 1)
      : chat.history_floor
  const token = createHash('sha256')
    .update(JSON.stringify([preview, last?.id, retry, floor, excluded, identity]))
    .digest('hex')
  return { preview: { ...preview, token }, images, originals, prompt, previous: last?.id, retry, floor, excluded }
}

export function preview(id, input, opts, transport) {
  return withDb('read', (db) => assemble(db, id, input, opts, transport).preview)
}

export function reserve(id, input, opts, transport) {
  return withDb('write', (db) => {
    const { preview, previous, retry, prompt, floor, excluded, images, originals } = assemble(db, id, input, opts, transport)
    if (opts.confirm !== preview.token)
      throw Error('The selection or context changed. Review the request again.')
    const { chat } = preview
    const requestId = opts.requestId ?? randomUUID()
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(requestId))
      throw Error('Use a lowercase UUID as the request ID.')
    if (db.prepare('SELECT 1 FROM attempts WHERE id=?').get(requestId))
      throw Error('This request was already recorded. Check history before trying again.')
    const created = now()
    const target = [chat.provider, chat.model, chat.effort]
    const turnId = retry
      ? previous
      : db
          .prepare('INSERT INTO turns(chat_id,prompt,created,provider,model,effort) VALUES(?,?,?,?,?,?)')
          .run(chat.id, prompt, created, ...target).lastInsertRowid
    db.prepare('UPDATE turns SET lease=?,expires=?,provider=?,model=?,effort=?,failed=0 WHERE id=?').run(
      requestId,
      Date.now() + LEASE_MS,
      ...target,
      turnId
    )
    const details = { access: preview.access, attachments: preview.attachments, activity: [], usage: {} }
    // Keep only explicitly selected copies, atomically with the attempt.
    // Bytes never enter event JSON, future context or the review transcript.
    if (opts.keepAttachments && originals.length) {
      db.exec('CREATE TABLE IF NOT EXISTS attachment_files (sha256 TEXT PRIMARY KEY, content BLOB NOT NULL)')
      const save = db.prepare('INSERT OR IGNORE INTO attachment_files VALUES (?,?)')
      for (const {sha256, bytes} of originals) save.run(sha256, bytes)
    }
    db.prepare(
      'INSERT INTO attempts(id,turn_id,provider,model,effort,created,digest,details) VALUES(?,?,?,?,?,?,?,?)'
    ).run(requestId, turnId, ...target, created, preview.token, JSON.stringify(details))
    for (const turn of excluded) db.prepare('INSERT OR IGNORE INTO excluded_context VALUES(?)').run(turn)
    const title =
      !previous && ['Novo chat', 'New chat'].includes(chat.title)
        ? Array.from(prompt.replace(/\s+/gu, ' ')).slice(0, 80).join('')
        : chat.title
    db.prepare('UPDATE chats SET title=?,updated=?,history_floor=?,revision=revision+1 WHERE id=?').run(
      title,
      created,
      floor,
      chat.id
    )
    // The local Code handoff needs the user's exact board choice, including
    // later lines and retries. Attachment excerpts must not influence it.
    return Object.defineProperties({ ...preview, requestId, turnId, details }, {
      images: { value: images },
      originalPrompt: { value: prompt }
    })
  })
}

// A long tool run or a pending approval must not become eligible for a
// concurrent retry. A stopped process leaves a finite lease for recovery.
export function heartbeat({ requestId, turnId, details }) {
  return withDb('write', (db) => {
    const active = db.prepare('UPDATE turns SET expires=? WHERE id=? AND lease=?')
      .run(Date.now() + LEASE_MS, turnId, requestId).changes
    if (active) db.prepare('UPDATE attempts SET details=? WHERE id=?').run(JSON.stringify(details), requestId)
    return Boolean(active)
  })
}

export function complete(
  { chat, requestId, turnId, details },
  answer,
  status = answer === undefined ? 'failed' : 'succeeded'
) {
  const result = withDb('write', (db) => {
    if (details) db.prepare('UPDATE attempts SET details=? WHERE id=?').run(JSON.stringify(details), requestId)
    const changed = db
      .prepare('UPDATE turns SET answer=?,failed=?,lease=NULL,expires=NULL WHERE id=? AND lease=?')
      .run(answer ?? null, answer === undefined ? 1 : 0, turnId, requestId).changes
    // Late delivery is evidence only. Never replace the chosen reply.
    db.prepare('INSERT INTO outcomes(id,status,finished,late_answer) VALUES(?,?,?,?)').run(
      requestId,
      changed ? status : 'late-' + status,
      now(),
      changed ? null : (answer ?? null)
    )
    db.prepare('UPDATE chats SET updated=?,revision=revision+1 WHERE id=?').run(now(), chat.id)
    return { changed, revision: find(db, chat.id).revision }
  })
  if (!result.changed) throw Error('This attempt finished late. Check its outcome in history.')
  return result.revision
}
