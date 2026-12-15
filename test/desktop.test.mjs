import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'

test('desktop requests use isolated chat state and explicit account review', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'fenix-desktop-'))
  process.env.ISSUEWORK_HOME = home
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const { desktopRequest: run } = await import('../src/desktop-chat.mjs')
  const send = { command: 'send', provider: 'demo', model: '', text: 'Example' }
  const first = await run(send)
  assert.equal(first.turns.length, 1)
  const id = first.chat.id
  const next = await run({ ...send, id, text: 'Second' })
  assert.equal(next.turns.length, 2)
  const older = await run({ command: 'show', id, turn: next.turns[1].id })
  assert.equal(older.turns.length, 1)
  const branch = await run({ command: 'branch', id, turn: first.turns[0].id, text: 'Branch' })
  assert.notEqual(branch.chat.id, id)
  assert.equal(branch.turns.length, 1)
  const pending = await run({ ...send, provider: 'codex', model: 'gpt-6-astra' })
  assert.ok(pending.review.token)
  assert.equal(pending.turns.length, 0)
  assert.deepEqual(await run({ command: 'files' }), [])
  await assert.rejects(run({ command: 'tool', text: 'cmd.exe' }), /Issuework command/)
  await assert.rejects(run({ command: 'build', text: home }), /platformio.ini/)
  const db = new DatabaseSync(path.join(home, 'chats.sqlite'))
  const data = Buffer.from('Offline example')
  const digest = createHash('sha256').update(data).digest('hex')
  try {
    db.exec('CREATE TABLE IF NOT EXISTS attachment_files (sha256 TEXT PRIMARY KEY, content BLOB NOT NULL)')
    db.prepare('INSERT INTO attachment_files VALUES (?, ?)').run(digest, data)
  } finally { db.close() }
  assert.equal(await run({ command: 'restore', id: digest }), data.toString('base64'))
  await assert.rejects(run({ command: 'restore', id: '0'.repeat(64) }), /No local copy/)
  assert.match(await run({ command: 'tool', text: '--help' }), /issuework/)
  process.env.FENIX_BOT_EXAMPLE_URL = 'https://x.ai/example'
  process.env.FENIX_BOT_EXAMPLE_TOKEN = 'synthetic'
  process.env.FENIX_BOT_EXAMPLE_MAILBOX = 'https://example.invalid/inbox'
  process.env.FENIX_BOT_EXAMPLE_READER = 'synthetic-reader'
  let ticket
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const body = JSON.parse(opts.body)
    if (body.ticket) {
      ticket = body.ticket
      assert.equal(ticket.length, 43)
      return new Response('OK')
    }
    const args = body.params.arguments
    assert.equal(args.channel, createHash('sha256').update(ticket).digest('hex'))
    return Response.json({ id: body.id, jsonrpc: '2.0', result: { content: [
      { text: JSON.stringify({ ...args, status: 'answered', answer: 'Received' }) }
    ] } })
  })
  await run({ command: 'bot', bot: 'example', text: 'Offline task' })
  const receipt = (await run({ command: 'receipts' }))[0]
  assert.equal(receipt.status, 'accepted')
  const collect = { command: 'collect', id: receipt.request_id }
  await assert.rejects(run({ ...collect, text: '{}' }), /matching bot/)
  assert.equal(await run(collect), 'Received')
  await assert.rejects(run(collect), /unanswered/)
})
