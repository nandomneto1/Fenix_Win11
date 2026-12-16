import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { catalog, validateCloud, responseTimeout } from '../src/cloud-chat.mjs'
import { streamRequest } from '../src/cloud-stream.mjs'

const astra = 'gpt-6.3-astra'
const levels = ['default', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']

test('only Astra 6.3 accepts persistent and existing ChatGPT choices still work', () => {
  const models = catalog().find(s => s.id === 'codex').models
  assert.equal(models[0].id, astra)
  assert.deepEqual(models[0].levels, levels)
  assert.equal(validateCloud('codex', astra).effort, 'default')
  assert.equal(validateCloud('codex', 'gpt-5.6-luna', 'max').effort, 'max')
  assert.throws(() => validateCloud('codex', 'gpt-5.6-luna', 'ultra'), /Unsupported/)
  assert.equal(validateCloud('codex', 'gpt-6.2-astra', 'ultra').effort, 'ultra')
  for (const service of catalog()) for (const model of service.models) {
    if (model.id !== astra)
      assert.throws(() => validateCloud(service.id, model.id, 'persistent'), /Unsupported/)
  }
})

test('persistent extends both Codex budgets without changing other timeouts', () => {
  for (const stream of [false, true]) {
    assert.equal(responseTimeout('codex', 'persistent', stream), 86_700_000)
    for (const effort of levels.slice(0, -1))
      assert.equal(responseTimeout('codex', effort, stream), stream ? 900_000 : 240_000)
    assert.equal(responseTimeout('claude', 'max', stream), stream ? 900_000 : 240_000)
  }
})

test('Codex receives the chosen effort without changes to workspace permissions', async () => {
  for (const effort of ['persistent', 'default', 'medium']) {
    const protocol = streamRequest({ ...validateCloud('codex', astra, effort),
      prompt: 'Example', access: { mode: 'none' }, cwd: process.cwd() })
    const sent = []
    const io = { send: msg => sent.push(msg), failure: msg => Error(msg) }
    protocol.start(io.send)
    await protocol.event({ id: 1, result: {} }, io)
    const thread = sent.find(m => m.method === 'thread/start').params
    assert.equal(thread.model, astra)
    assert.equal(thread.sandbox, 'read-only')
    assert.deepEqual(thread.environments, [])
    await protocol.event({ id: 3, result: { thread: { id: 'example' } } }, io)
    const turn = sent.find(m => m.method === 'turn/start').params
    assert.equal(turn.effort, effort === 'default' ? undefined : effort)
    assert.equal(turn.threadId, 'example')
  }
})

test('desktop saves the selected mode and requires review before any account request', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'fenix-astra-'))
  const before = process.env.ISSUEWORK_HOME
  process.env.ISSUEWORK_HOME = home
  t.after(() => {
    if (before === undefined) delete process.env.ISSUEWORK_HOME
    else process.env.ISSUEWORK_HOME = before
    rmSync(home, { recursive: true, force: true })
  })
  const { desktopRequest } = await import('../src/desktop-chat.mjs')
  const request = { command: 'send', provider: 'codex', model: astra, text: 'Example' }
  const pending = await desktopRequest({ ...request, effort: 'persistent' })
  assert.ok(pending.review.token)
  assert.equal(pending.turns.length, 0)
  const id = pending.chat.id
  const reopened = await desktopRequest({ command: 'show', id })
  assert.equal(reopened.chat.effort, 'persistent')
  const normal = await desktopRequest({ ...request, id, effort: 'default' })
  assert.equal(normal.chat.effort, 'default')
  assert.ok(normal.review.token)
  assert.notEqual(pending.review.token, normal.review.token)
})
