import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { approve, createSession, planSession, runTest } from '../src/core.mjs'
import { createDemo } from '../src/demo.mjs'
import { canonicalTarget, present, readText } from '../src/files.mjs'
import { propose, validateProposal } from '../src/providers.mjs'
import { Store } from '../src/store.mjs'

const input = {
  issue: 'Use the reviewed text',
  files: [{ path: 'note.txt', text: 'start\nlocal-content-canary\nend\n' }]
}
const edit = { path: 'note.txt', search: 'start', replace: 'begin' }
const proposal = { plan: ['Change the introduction.'], edits: [edit] }

function temp(t) {
  const parent = fs.realpathSync.native(os.tmpdir())
  const dir = fs.mkdtempSync(path.join(parent, 'issuework-boundary-'))
  t.after(() => {
    const actual = fs.realpathSync.native(dir)
    assert.equal(path.dirname(actual), parent)
    assert.match(path.basename(actual), /^issuework-boundary-[a-zA-Z0-9]+$/)
    fs.rmSync(actual, { recursive: true, force: true, maxRetries: 3 })
  })
  return dir
}

function mockOllama(t, ...replies) {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.ok(calls.length < replies.length, 'unexpected provider request')
    assert.equal(options.redirect, 'error')
    assert.equal(options.method, 'POST')
    const reply = replies[calls.length]
    calls.push({ url: String(url), body: JSON.parse(options.body) })
    return typeof reply === 'string' ? new Response(reply) : Response.json(reply)
  })
  return calls
}

test('proposal validation accepts exact selected edits and refuses ambiguity, new paths and unknown actions', () => {
  const result = validateProposal(input, proposal)
  assert.deepEqual(result.changed, [{
    path: 'note.txt', before: input.files[0].text, after: 'begin\nlocal-content-canary\nend\n'
  }])
  const repeated = { ...input, files: [{ path: 'note.txt', text: 'start start' }] }
  assert.throws(() => validateProposal(repeated, proposal), /exactly once/)
  const overlapping = { ...input, files: [{ path: 'note.txt', text: 'aaa' }] }
  assert.throws(() => validateProposal(overlapping, { ...proposal, edits: [{ ...edit, search: 'aa' }] }), /exactly once/)
  for (const bad of [
    { ...edit, path: 'other.txt' },
    { ...edit, path: '../other.txt' },
    { ...edit, action: 'run' },
    { ...edit, replace: '\u0000' },
    { ...edit, replace: '\ud800' },
    { ...edit, search: 'absent' }
  ]) {
    assert.throws(() => validateProposal(input, { ...proposal, edits: [bad] }))
  }
  assert.throws(() => validateProposal(input, { ...proposal, tools: ['run'] }), /Invalid proposal shape/)
  assert.throws(() => validateProposal(input, { plan: proposal.plan, edits: [{ command: 'run' }] }))
  assert.equal(input.files[0].text, 'start\nlocal-content-canary\nend\n')
})

test('path and decoder boundaries preserve UTF-8 bytes and refuse invalid, metadata and outside files', t => {
  const dir = temp(t)
  fs.writeFileSync(path.join(dir, 'ok.txt'), '\ufeffolá\r\n')
  fs.writeFileSync(path.join(dir, 'invalid.txt'), Buffer.from([0xc3, 0x28]))
  fs.writeFileSync(path.join(dir, 'binary.txt'), Buffer.from([0x61, 0, 0x62]))
  assert.equal(readText(dir, 'ok.txt'), '\ufeffolá\r\n')
  assert.throws(() => readText(dir, 'invalid.txt'), /encoded data|UTF-8/i)
  assert.throws(() => readText(dir, 'binary.txt'), /UTF-8/)
  for (const name of ['../outside.txt', '.git/config', 'NUL.txt', 'ok.txt:stream', '/ok.txt', 'folder\\ok.txt']) {
    assert.throws(() => canonicalTarget(dir, name), /Invalid or reserved path/)
  }
  assert.deepEqual(fs.readFileSync(path.join(dir, 'invalid.txt')), Buffer.from([0xc3, 0x28]))
})

test('terminal presentation escapes controls and directional marks while preserving visible text and line boundaries', () => {
  const text = 'review\n\tA\u001b[31mB\rC\bD\u202e.txt\u2066\u009b'
  assert.equal(present(text), 'review\n\tA\\u001b[31mB\\u000dC\\u0008D\\u202e.txt\\u2066\\u009b')
  assert.equal(present(present(text)), present(text))
})

test('an Ollama remote-model declaration stops before repository content is sent', async t => {
  for (const [field, info] of Object.entries({
    remote_model: { remote_model: 'hosted-model' },
    remote_host: { remote_host: 'https://model.example.invalid' },
    modelfile: { modelfile: 'FROM example-cloud' }
  })) {
    await t.test(field, async sub => {
      const calls = mockOllama(sub, info)
      await assert.rejects(propose('ollama', 'local-alias', input), /Remote Ollama models/)
      assert.deepEqual(calls, [{
        url: 'http://127.0.0.1:11434/api/show', body: { model: 'local-alias' }
      }])
    })
  }
})

test('mock local Ollama sends one structured chat request after model inspection and reports supplied usage', async t => {
  const calls = mockOllama(t, { modelfile: 'FROM local-model' }, {
    model: 'local-model', done: true, done_reason: 'stop', prompt_eval_count: 70,
    eval_count: 20, total_duration: 2_500_000, message: { content: JSON.stringify({
      plan: proposal.plan, edits: [{ path: edit.path, search: edit.search, write: edit.replace }]
    }) }
  })
  const result = await propose('ollama', 'local-model', input)
  assert.deepEqual(calls.map(call => call.url), [
    'http://127.0.0.1:11434/api/show', 'http://127.0.0.1:11434/api/chat'
  ])
  assert.deepEqual(JSON.parse(calls[1].body.messages[1].content), input)
  assert.equal(calls[1].body.messages[1].role, 'user')
  assert.equal(calls[1].body.stream, false)
  assert.deepEqual(calls[1].body.format.required, ['plan', 'edits'])
  assert.deepEqual(result.proposal, proposal)
  assert.equal(result.usage.inputTokens, 70)
  assert.equal(result.usage.outputTokens, 20)
  assert.equal(result.usage.serverMs, 3)
})

test('malformed or truncated mock Ollama replies never produce an actionable proposal', async t => {
  await t.test('malformed model metadata', async sub => {
    const calls = mockOllama(sub, 'invalid JSON', {}, { modelfile: 'FROM local-model', error: 'unavailable' })
    await assert.rejects(propose('ollama', 'local-model', input), SyntaxError)
    await assert.rejects(propose('ollama', 'local-model', input), /confirm a local model/)
    await assert.rejects(propose('ollama', 'local-model', input), /confirm a local model/)
    assert.equal(calls.length, 3)
    for (const call of calls) {
      assert.equal(call.url, 'http://127.0.0.1:11434/api/show')
      assert.deepEqual(call.body, { model: 'local-model' })
    }
  })
  for (const [label, reply] of Object.entries({
    incomplete: { done: false },
    truncated: { done: true, done_reason: 'length' },
    'malformed proposal': { done: true, message: { content: '{' } }
  })) {
    await t.test(label, async sub => {
      const calls = mockOllama(sub, { modelfile: 'FROM local-model' }, reply)
      await assert.rejects(propose('ollama', 'local-model', input))
      assert.equal(calls.length, 2)
    })
  }
})

test('only explicit test execution runs the test and the child lacks workspace write or subprocess permission', async t => {
  const dir = temp(t)
  const previous = process.env.ISSUEWORK_HOME
  process.env.ISSUEWORK_HOME = path.join(dir, 'state')
  const store = new Store()
  try {
    const repo = createDemo(path.join(dir, 'repo'))
    const testPath = 'permissions.test.mjs'
    fs.writeFileSync(path.join(repo, testPath), [
      "import assert from 'node:assert/strict'",
      "import { writeFileSync } from 'node:fs'",
      "import test from 'node:test'",
      "test('checked the child permissions', () => {",
      "  assert.equal(process.permission.has('child'), false)",
      "  assert.equal(process.permission.has('fs.write', process.cwd()), false)",
      "  assert.throws(() => writeFileSync('test-draft.txt', 'example'), { code: 'ERR_ACCESS_DENIED' })",
      "})", ''
    ].join('\n'))
    const s = createSession(store, {
      repo, issue: 'Free shipping at the $50 threshold', paths: ['shipping.mjs', testPath], provider: 'fixture'
    })
    await planSession(store, s.id)
    approve(store, s.id, store.get(s.id).receipt)
    for (const value of [undefined, false, 1, 'true', { allow: true }]) {
      const preview = runTest(store, s.id, testPath, value)
      assert.match(preview.output, /Test has not run/)
      assert.equal(store.get(s.id).tests.length, 0)
    }
    const executed = runTest(store, s.id, testPath, true)
    assert.equal(executed.status, 0, executed.output)
    assert.match(executed.output, /ok 1 - checked the child permissions/)
    assert.equal(store.get(s.id).tests.length, 1)
    assert.equal(fs.existsSync(path.join(repo, 'test-draft.txt')), false)
  } finally {
    store.close()
    if (previous === undefined) delete process.env.ISSUEWORK_HOME
    else process.env.ISSUEWORK_HOME = previous
  }
})
