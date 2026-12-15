import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { approve, checkCandidate, createSession, planSession, runTest, undo } from '../src/core.mjs'
import { createDemo } from '../src/demo.mjs'
import { hash } from '../src/files.mjs'
import { activeLessons, lessonCommand, observeLesson } from '../src/learning.mjs'
import { messages, propose } from '../src/providers.mjs'
import { Store } from '../src/store.mjs'

function setup(t) {
  const parent = fs.realpathSync.native(os.tmpdir())
  const dir = fs.mkdtempSync(path.join(parent, 'issuework-learning-'))
  const prior = process.env.ISSUEWORK_HOME
  process.env.ISSUEWORK_HOME = path.join(dir, 'state')
  const store = new Store()
  t.after(() => {
    store.close()
    if (prior === undefined) delete process.env.ISSUEWORK_HOME
    else process.env.ISSUEWORK_HOME = prior
    const target = fs.realpathSync.native(dir)
    assert.equal(path.dirname(target), parent)
    assert.match(path.basename(target), /^issuework-learning-[A-Za-z0-9]+$/)
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 3 })
  })
  const repo = createDemo(path.join(dir, 'project'))
  const session = (paths = ['shipping.mjs','shipping.test.mjs'], root = repo) =>
    createSession(store, { issue: 'Shipping at the $50 threshold', repo: root, paths, provider: 'fixture' })
  const command = (action, ...args) => lessonCommand(store, [action, repo, ...args])
  const idFor = kind => {
    const line = command('list').split('\n').find(s => s.includes(' ' + kind + ' '))
    assert.ok(line, command('list'))
    return line.split(' ')[0]
  }
  return { store, dir, repo, session, command, idFor }
}

test('a real failed test produces a pending lesson; only approval changes a later matching provider prompt', async t => {
  const w = setup(t)
  const file = path.join(w.repo, 'shipping.test.mjs')
  const original = fs.readFileSync(file, 'utf8')
  fs.appendFileSync(file, "\nthrow Error('raw-output-private-sentinel')\n")
  const source = w.session()
  await planSession(w.store, source.id)
  const receipt = w.store.get(source.id).receipt
  approve(w.store, source.id, receipt)
  assert.notEqual(runTest(w.store, source.id, 'shipping.test.mjs', true).status, 0)
  const id = w.idFor('test-failed')
  assert.match(w.command('list'), /pending test-failed.*observations 1/)
  assert.doesNotMatch(w.command('show', id), /raw-output-private-sentinel/)
  const failed = w.store.get(source.id)
  observeLesson(w.store, failed, { type:'test', runId:failed.tests[0].id })
  assert.match(w.command('list'), /observations 1/)
  undo(w.store, source.id, receipt)
  fs.writeFileSync(file, original)

  const older = w.session()
  assert.deepEqual(activeLessons(w.store, older), [])
  w.command('accept', id)
  assert.deepEqual(activeLessons(w.store, older), [])
  assert.deepEqual(activeLessons(w.store, source), [])
  assert.deepEqual(activeLessons(w.store, w.session(['shipping.mjs'])), [])
  const elsewhere = createDemo(path.join(w.dir, 'another-project'))
  assert.deepEqual(activeLessons(w.store, w.session(undefined, elsewhere)), [])
  assert.throws(() => lessonCommand(w.store, ['show', elsewhere, id]), /Unknown lesson/)

  const newer = w.session()
  let captured
  await planSession(w.store, newer.id, async (provider, model, input) => {
    captured = messages(input)
    return propose(provider, model, input)
  })
  const hints = JSON.parse(captured[1].content).projectLessons
  assert.equal(hints.length, 1)
  assert.deepEqual(Object.keys(hints[0]).sort(), ['guidance','path'])
  assert.equal(hints[0].path, 'shipping.test.mjs')
  assert.match(hints[0].guidance, /assertions/)
  assert.doesNotMatch(JSON.stringify(captured), /raw-output-private-sentinel/)
  assert.deepEqual(w.store.get(newer.id).lessonIds, [id])
  w.command('retire', id)
  assert.deepEqual(activeLessons(w.store, w.session()), [])
})

test('rejected edits deduplicate on retry; forgetting removes evidence and prevents replay', async t => {
  const w = setup(t)
  const source = w.session()
  const bad = {plan:['Should stay local'], edits:[{path:'outside.txt',search:'private-model-sentinel',replace:'other'}]}
  const rejected = () => planSession(w.store, source.id, async () => ({ proposal:bad, usage:{} }))
  await assert.rejects(rejected())
  await assert.rejects(rejected())
  const line = w.command('list')
  assert.match(line, /pending proposal-.*observations 1/)
  const id = line.split(' ')[0]
  assert.doesNotMatch(w.command('show', id), /private-model-sentinel|outside.txt/)
  w.command('forget', id)
  assert.throws(() => w.command('show', id), /Unknown lesson/)
  await assert.rejects(rejected())
  assert.match(w.command('list'), /No lessons/)
  const codes = ['format','scope','search','syntax','incomplete']
  for (const code of codes) {
    observeLesson(w.store, source, {type:'proposal-rejected', code, key:hash('fresh-' + code)})
    w.command('accept', w.idFor('proposal-' + code))
  }
  const hints = activeLessons(w.store, w.session())
  assert.deepEqual(hints.map(h => h.kind), ['proposal-incomplete','proposal-syntax','proposal-search'])
})

test('unselected hidden candidate tests create no lesson; opposite approved test guidance replaces a prior outcome', async t => {
  const w = setup(t)
  const s = w.session()
  await planSession(w.store, s.id)
  const hidden = 'undisclosed-contract.test.mjs'
  fs.writeFileSync(path.join(w.repo, hidden), "import test from 'node:test'\ntest('unseen',()=>{})\n")
  assert.equal(checkCandidate(w.store, s.id, hidden, true).status, 0)
  assert.match(w.command('list'), /No lessons/)
  assert.equal(checkCandidate(w.store, s.id, 'shipping.test.mjs', true).status, 0)
  const pass = w.idFor('test-passed')
  assert.match(w.command('show', pass), /candidate test passed/)
  assert.doesNotMatch(w.command('show', pass), /undisclosed-contract/)
  w.command('accept', pass)
  approve(w.store, s.id, w.store.get(s.id).receipt)
  fs.appendFileSync(path.join(w.repo, 'shipping.test.mjs'), "\nthrow Error('deliberate red test')\n")
  assert.notEqual(runTest(w.store, s.id, 'shipping.test.mjs', true).status, 0)
  const fail = w.idFor('test-failed')
  assert.deepEqual(activeLessons(w.store, w.session()).map(h => h.id), [pass])
  w.command('accept', fail)
  assert.match(w.command('show', pass), /retired on acceptance/)
  assert.deepEqual(activeLessons(w.store, w.session()).map(h => h.id), [fail])
})

test('optional model reflection and human correction stay pending, record provenance and may be forgotten', async t => {
  const w = setup(t)
  const s = w.session()
  await planSession(w.store, s.id)
  approve(w.store, s.id, w.store.get(s.id).receipt)
  fs.appendFileSync(path.join(w.repo, 'shipping.test.mjs'), "\nconsole.log('private-output-marker')\n")
  assert.equal(runTest(w.store, s.id, 'shipping.test.mjs', true).status, 0)
  const id = w.idFor('test-passed')
  const guidance = 'Compare the boundary subtotal with one amount immediately below it before verifying the shipping policy.'
  const args = ['reflect', w.repo, id, '--model', 'local-test']
  let supplied
  await lessonCommand(w.store, args, async (model, context) => {
    supplied = context
    assert.equal(model, 'local-test')
    return { guidance, usage: {inputTokens:10,outputTokens:12,extra:'PRIVATE'} }
  })
  assert.match(JSON.stringify(supplied), /threshold|subtotal/)
  assert.match(JSON.stringify(supplied), /working test passed/)
  assert.doesNotMatch(JSON.stringify(supplied), /private-output-marker/)
  assert.deepEqual(activeLessons(w.store, w.session()), [])
  assert.match(w.command('show', id), /Author local model \/ local-test/)
  assert.doesNotMatch(w.command('show', id), /PRIVATE/)
  const review=path.join(w.repo,'boundary-review.json')
  const testSource=(file,regex)=>"require('node:test')('covers boundary',()=>require('node:assert/strict').match(require('node:fs').readFileSync('"+file+"','utf8'),"+regex+"))"
  const writeReview=regex=>fs.writeFileSync(review,JSON.stringify({format:1,extension:'mjs',cases:['covers boundary'],
    patchTest:testSource('candidate.mjs',/freeShipping\(50\), true/),wordingTest:testSource('lesson.txt',regex)}))
  writeReview(/boundary subtotal/)
  w.command('accept', id,'--checks',review)
  assert.equal(activeLessons(w.store, w.session())[0].guidance, guidance)
  await assert.rejects(lessonCommand(w.store,args,() => assert.fail('must not send context')), /Retire/)
  assert.throws(() => w.command('edit', id, '--text', 'overwritten'), /Retire/)
  w.command('retire', id)
  await assert.rejects(lessonCommand(w.store,args,async () => {
    w.command('edit', id, '--text', 'Compare below, equal and above the selected shipping boundary.')
    return {guidance:'Stale model result.'}
  }), /changed during reflection/)
  assert.match(w.command('show', id), /Author user/)
  assert.doesNotMatch(w.command('show', id), /Stale model result/)
  assert.throws(() => w.command('edit', id, '--text', 'invalid\u001btext'), /plain-text/)
  assert.throws(()=>w.command('accept', id),/Independent patch and wording/)
  writeReview(/below, equal and above/)
  w.command('accept', id,'--checks',review)
  assert.match(activeLessons(w.store,w.session())[0].guidance, /below, equal and above/)
  w.command('forget', id)
  assert.deepEqual(activeLessons(w.store, w.session()), [])
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM project_lesson_drafts').get().n, 0)
})

test('the default reflection adapter checks model locality before sending lesson observations', async t => {
  const w = setup(t)
  observeLesson(w.store,w.session(),{type:'proposal-rejected',code:'format',key:hash('observation')})
  const id = w.idFor('proposal-format')
  const requests = []
  t.mock.method(globalThis,'fetch',async (url, options) => {
    requests.push({url:String(url),body:JSON.parse(options.body)})
    return Response.json({remote_model:'remote-alias'})
  })
  await assert.rejects(w.command('reflect', id, '--model', 'alias'), /Remote Ollama/)
  assert.equal(requests.length, 1)
  assert.deepEqual(requests[0].body, {model:'alias'})
  assert.deepEqual(activeLessons(w.store,w.session()), [])
  assert.match(lessonCommand(w.store, ['--help']), /lessons reflect/)
})
