import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import * as chat from '../src/chat-state.mjs'

const local = { provider: 'llamacpp', model: 'synthetic', effort: 'default' }
const transport = { validate() {} }

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'issuework-history-test-'))
  const home = process.env.ISSUEWORK_HOME
  process.env.ISSUEWORK_HOME = root
  t.after(() => {
    if (home === undefined) delete process.env.ISSUEWORK_HOME
    else process.env.ISSUEWORK_HOME = home
    fs.rmSync(root, { recursive: true, force: true })
  })
  const { id } = chat.create('Active', local)
  const file = path.join(root, 'chats.sqlite')
  function withDb(fn) {
    const db = new DatabaseSync(file)
    try { return fn(db) } finally { db.close() }
  }
  return { id, file, withDb }
}

test('ID lookup and resume preserve prefixes, ambiguity and last-write ties without writes', t => {
  const { id, file, withDb } = fixture(t)
  const first = 'abcdffff-0000-4000-8000-000000000001'
  const latest = 'abcdffff-0000-4000-8000-000000000002'
  withDb(db => {
    db.prepare("UPDATE chats SET id=?,updated='2000' WHERE id=?").run(first, id)
    db.prepare("INSERT INTO chats(id,title,updated,provider) VALUES(?,'Latest','2000','demo')").run(latest)
  })
  const before = fs.readFileSync(file)
  assert.throws(() => chat.getChat('ABCD'), /Ambiguous/)
  assert.throws(() => chat.getChat('abcd*'), /Use a chat ID/)
  assert.throws(() => chat.getChat('abcd?'), /Use a chat ID/)
  assert.throws(() => chat.getChat('abcd['), /Use a chat ID/)
  assert.throws(() => chat.getChat('fefe'), /not found/)
  assert.equal(chat.getChat(first.toUpperCase()).id, first)
  assert.equal(chat.getChat(undefined, true).id, latest)
  assert.deepEqual(chat.listChats().map(c => c.id), [latest, first])
  assert.deepEqual(fs.readFileSync(file), before)
  withDb(db => db.prepare("UPDATE chats SET id='abcd0' WHERE id=?").run(first))
  assert.equal(chat.getChat('abcdf').id, latest)
  assert.equal(chat.getChat('ABCD0').id, 'abcd0')
})

test('a pre-index r26 database stays read-only until sending, then gains compact history indexes', t => {
  const { id, file, withDb } = fixture(t)
  withDb(db => {
    db.exec('DROP INDEX IF EXISTS chats_updated; DROP INDEX IF EXISTS turns_context')
    const add = db.prepare(`INSERT INTO turns(chat_id,prompt,answer,created,provider)
      VALUES(?,?,?,'2000',?)`)
    for (let i = 0; i < 20; i++) add.run(id, 'q' + i, 'a', 'llamacpp')
    add.run(id, 'Demo', 'Demo', 'demo')
  })
  const before = fs.readFileSync(file)
  const view = chat.preview(id, 'Continue', {}, transport)
  assert.equal(view.sources.length, 12)
  assert.equal(view.omitted, 8)
  assert.deepEqual(view.omittedTurns.map(turn => turn.id), [8, 7, 6, 5, 4, 3, 2, 1])
  assert.deepEqual(fs.readFileSync(file), before)
  const attempt = chat.reserve(id, 'Continue', { confirm: view.token }, transport)
  chat.complete(attempt, 'Done')
  const again = chat.preview(id, 'Next', {}, transport)
  assert.equal(again.omitted, 9)
  assert.equal(again.sources.at(-1).id, attempt.turnId)
  assert.ok(!again.payload.includes('Demo'))
  withDb(db => {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.ok(db.prepare('PRAGMA index_list(chats)').all().some(i => i.name === 'chats_updated'))
    assert.ok(db.prepare('PRAGMA index_list(turns)').all().some(i => i.name === 'turns_context' && i.partial))
  })
})
