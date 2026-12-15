import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { canonicalTarget, diff, directoryIdentity, gitRoot, hash, inspectStage, inverse, prepareStage, present, readText, relativeParts, setText, tempDir } from './files.mjs'
import { checkLocation } from './store.mjs'
import { propose, validateProposal } from './providers.mjs'
import {defaultDeepseekModel,deepseekModelName,isDeepseekLessonModel} from './deepseek.mjs'
import { defaultGrokModel, grokAllowed } from './openai-compat.mjs'
import { checkSyntax } from './syntax.mjs'
import { beginLessonAttempt, observeLesson } from './learning.mjs'
import { finishLessonAttempt } from './lesson-attempts.mjs'
import { allTestsIgnored, inconclusiveCheck } from './test-evidence.mjs'
import { requireProjectAction } from './project-policy.mjs'

const now = () => new Date().toISOString()
const record = (s, event) => s.history.push({ time: now(), event })

function phase(s, ...allowed) {
  if (!allowed.includes(s.phase)) throw Error('Session is ' + s.phase + '. Expected ' + allowed.join(' or '))
}
function requireReceipt(s, receipt) {
  if (!s.receipt || receipt !== s.receipt) throw Error('Supply the exact receipt printed beside this proposal')
}
function requirePlanningBase(s) {
  if (!s.revisionGuards?.length) return
  const last = new Map(s.tests.filter(t => t.stage === 'revision-base').map(t => [t.path,t]))
  if (s.revisionBaseFailed || s.revisionChild || s.revisionGuards.some(g =>
    last.get(g.path)?.status !== 0 || inconclusiveCheck(last.get(g.path)) || last.get(g.path)?.sourceHash !== g.sourceHash)) {
    throw Error('Continue the checked workflow with revise')
  }
}
export function requireRepo(s) {
  if (gitRoot(s.repo) !== s.repo) throw Error('Repository identity changed')
  checkLocation(s.repo)
  if (s.directoryId !== directoryIdentity(s.repo)) throw Error('The session belongs to a different directory')
}

export function createSession(store, { repo, issue, paths, provider = 'fixture', model }) {
  const root = gitRoot(repo)
  checkLocation(root)
  if (typeof issue !== 'string' || !issue.trim() || issue.length > 8000) throw Error('Supply a nonempty issue of up to 8,000 characters')
  if (!Array.isArray(paths) || !paths.length || paths.length > 16) throw Error('Select between 1 and 16 files with --file')
  if (provider==='deepseek')model??=defaultDeepseekModel
  if (provider==='grok')model??=defaultGrokModel
  if (provider==='llamacpp')model??='local'
  if (!['fixture','ollama','deepseek','llamacpp','grok'].includes(provider) || (provider === 'ollama' && (!model||isDeepseekLessonModel(model))) ||
      (provider==='deepseek'&&!deepseekModelName(model)) || (['llamacpp','grok'].includes(provider) && (typeof model!=='string'||model.includes('://')))) throw Error('Select fixture, a local Ollama model, a local llama.cpp server, or a DeepSeek or Grok API model')
  if (provider==='grok' && !grokAllowed()) throw Error('Grok is off. Opt in for this run with ISSUEWORK_GROK=1 (selected context is sent to api.x.ai).')
  if (provider === 'fixture' && model) throw Error('The deterministic fixture takes no model')
  if (['deepseek','grok'].includes(provider)) requireProjectAction(store, root, 'provider.remote')
  const seen = new Set()
  const files = paths.map(name => {
    // Conservative case folding also avoids aliases in an exported session on Windows.
    const key = canonicalTarget(root,name).normalize('NFC').toLowerCase()
    if (seen.has(key)) throw Error('Duplicate selected file: ' + name)
    seen.add(key)
    return { path: name, text: readText(root, name) }
  })
  if (files.reduce((n,f) => n + Buffer.byteLength(f.text), 0) > 256 * 1024) throw Error('Select at most 256 KiB of source')
  const s = { version: 1, id: randomUUID(), repo: root, directoryId: directoryIdentity(root),
    issue, files, provider, model: model || null, phase: 'planning', history: [], tests: [] }
  record(s, 'Captured user-selected files')
  store.save(s)
  return s
}

export function redirectSession(store, id, issue) {
  return store.transaction(() => {
    const original = store.get(id)
    requireRepo(original)
    const next = createSession(store, {
      repo: original.repo, issue, paths: original.files.map(f => f.path), provider: original.provider,
      model: original.model ?? undefined
    })
    next.redirectedFrom = original.id
    record(next, 'Redirected from session ' + original.id)
    store.save(next)
    return next
  })
}

export async function planSession(store, id, generate = propose) {
  const s = store.get(id)
  phase(s,'planning')
  requirePlanningBase(s)
  requireRepo(s)
  const start = performance.now()
  let correction, validated, result, attempt
  const attempts = []
  const limit = s.provider === 'fixture' ? 1 : 2
  for (let i = 0; i < limit; i++) {
    if (['deepseek','grok'].includes(s.provider)) requireProjectAction(store, s.repo, 'provider.remote')
    result = undefined
    attempt=beginLessonAttempt(store,s,'planning',i+1)
    const input={issue:s.issue,files:s.files}
    if (attempt.lessons.length) input.projectLessons=attempt.lessons
    try {
      result = await attempt.run(()=>generate(s.provider, s.model, structuredClone(input), correction))
      attempts.push(result.usage)
      validated = validateProposal(input, result.proposal)
      checkSyntax(validated.changed)
      break
    } catch (e) {
      if (!result && !['incomplete','format','scope'].includes(e.code)) {
        finishLessonAttempt(store,attempt,'error')
        throw e
      }
      finishLessonAttempt(store,attempt,'declined')
      if (!result && e.usage) attempts.push(e.usage)
      const code = ['syntax','incomplete','format','scope','search'].includes(e.code) ? e.code : 'invalid'
      store.transaction(() => {
        const current = store.get(id)
        phase(current, 'planning')
        record(current, 'Declined provider proposal: ' + e.message + ' | usage ' + JSON.stringify(result?.usage ?? e.usage ?? {}))
        current.history.at(-1).lessonAttemptId=attempt.id
        observeLesson(store,current,{ type:'proposal-rejected', code, key:hash(JSON.stringify(result?.proposal ?? code)) })
        store.save(current)
      })
      if (i + 1 === limit) throw e
      correction = { proposal: result?.proposal, wire: result?.wire, reason: e.message, code }
    }
  }
  const { plan, changed } = validated
  finishLessonAttempt(store,attempt,'unpublished')
  const patches = changed.map(diff)
  store.transaction(() => {
    const current = store.get(id)
    phase(current,'planning')
    requirePlanningBase(current)
    if (JSON.stringify(current.revisionGuards) !== JSON.stringify(s.revisionGuards)) throw Error('Continue the checked workflow with revise')
    const usage = { ...result.usage, attempts: attempts.length,
      inputTokens: attempts.reduce((n,a) => n + (a.inputTokens || 0),0),
      outputTokens: attempts.reduce((n,a) => n + (a.outputTokens || 0),0) }
    if (attempts.some(a => 'serverMs' in a)) usage.serverMs = attempts.reduce((n,a) => n + (a.serverMs || 0),0)
    Object.assign(current, { plan, changed, patches, usage, syntaxChecked:true, lessonIds: attempt.lessons.map(l => l.id),
      proposalMs: Math.round(performance.now() - start), phase: 'proposed' })
    current.receipt = hash(JSON.stringify([current.version,current.id,current.repo,current.issue,current.files,plan,changed]))
    record(current, 'Saved exact proposal for review')
    store.save(current)
    finishLessonAttempt(store,attempt,'proposed',current)
  })
}

export function deny(store, id) {
  store.transaction(() => {
    const s = store.get(id)
    phase(s,'planning','proposed')
    s.phase = 'denied'
    record(s,'User denied proposal')
    store.save(s)
  })
}

function authorize(store, id, receipt, action) {
  store.transaction(() => {
    const s = store.get(id)
    phase(s, action === 'apply' ? 'proposed' : 'applied')
    requireReceipt(s, receipt)
    requireRepo(s)
    store.checkPending(s)
    if (action === 'apply') {
      requireProjectAction(store, s.repo, 'apply')
      if (!s.syntaxChecked) checkSyntax(s.changed)
      for (const f of s.files) {
        if (readText(s.repo,f.path) !== f.text) throw Error('Stale preview: ' + f.path + '. Start a new proposal.')
      }
      requireCandidateChecks(s)
      s.intent = s.changed
      s.phase = 'applying'
    } else {
      s.intent = s.changed.map(f => {
        const before = readText(s.repo, f.path)
        return { path: f.path, before, after: inverse(f, before) }
      })
      s.phase = 'reverting'
    }
    s.intent = s.intent.map(f => prepareStage(s.repo, f))
    record(s, 'User authorized ' + action + ' for receipt ' + receipt)
    store.save(s)
  })
  recover(store, id)
}

export const approve = (store, id, receipt) => authorize(store,id,receipt,'apply')
export const undo = (store, id, receipt) => authorize(store,id,receipt,'undo')

export function recover(store, id) {
  // Old version-1 intents lacked staging filenames. Persist new names before
  // writing. Never guess which pre-existing unjournaled file might be ours.
  if (store.get(id).intent?.some(f => f.stage === undefined)) {
    store.transaction(() => {
      const s = store.get(id)
      if (!s.intent) return
      requireRepo(s)
      store.checkPending(s)
      s.intent = s.intent.map(f => f.stage === undefined ? prepareStage(s.repo, f) : f)
      store.save(s)
    })
  }
  store.transaction(() => {
    const s = store.get(id)
    if (s.phase === 'applied' || s.phase === 'reverted') return
    phase(s,'applying','reverting')
    requireRepo(s)
    store.checkPending(s)
    const pending = []
    for (const f of s.intent) {
      const current = readText(s.repo,f.path)
      const stage = inspectStage(s.repo, f)
      if (current !== f.after && current !== f.before) throw Error('Recovery conflict in ' + f.path + '. See resume for the saved patch. Preserve your edits and restore an expected preimage before retrying.')
      if (current !== f.after || stage.stat) pending.push(f)
    }
    // Intent has already committed. A process exit anywhere in this loop leaves it recoverable.
    for (const f of pending) setText(s.repo, f)
    s.phase = s.phase === 'applying' ? 'applied' : 'reverted'
    delete s.intent
    record(s,'Completed ' + s.phase)
    if (s.phase === 'applied' && s.revisionOf) observeLesson(store,s,{type:'revision-applied'})
    store.save(s)
  })
}

export function digestFiles(files) {
  return hash(JSON.stringify(files.map(f => [f.path, hash(f.text)])))
}

export function executeTestSnapshot(files, testPath, timeout = 30000) {
  if (!files.some(f => f.path === testPath) || !/\.(c|m)?js$/.test(testPath)) throw Error('Test must be a JavaScript file in the approved snapshot')
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 30000) throw Error('Invalid snapshot timeout')
  for (const f of files) relativeParts(f.path)
  return tempDir('issuework-test-', dir => {
    for (const f of files) {
      const target = path.join(dir, f.path)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, f.text, { flag: 'wx', mode: 0o600 })
    }
    const args = ['--no-warnings','--permission','--allow-fs-read=' + dir,'--test','--test-isolation=none','--test-reporter=tap','--', './' + testPath]
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(systemroot|windir|comspec|lang|lc_all)$/i.test(k)))
    const result = spawnSync(process.execPath,args,{ cwd: dir, env, windowsHide: true, encoding: 'utf8', timeout, maxBuffer: 128 * 1024, killSignal: 'SIGKILL' })
    const output = [result.stdout,result.stderr,result.error?.message].filter(Boolean).join('\n')
    const verification = result.status === 0 && allTestsIgnored(output) ? {verification:'incomplete'} : {}
    return { status: result.status ?? 1, output: output.slice(0, 64000), signal: result.signal,...verification }
  })
}

export function captureTestSnapshot(s, testPath) {
  phase(s, 'applied')
  requireRepo(s)
  if (!s.files.some(f => f.path === testPath) || !/\.(c|m)?js$/.test(testPath)) throw Error('Choose a selected JavaScript test file')
  const files = s.files.map(f => ({ path: f.path, text: readText(s.repo,f.path) }))
  return { files, digest: digestFiles(files) }
}

function requireCandidateChecks(s) {
  if (s.revisionBlocked || s.revisionChild) throw Error('This candidate failed revision or was superseded. Review its revision child.')
  if (s.changed.some(f => s.revisionProtected?.includes(f.path))) throw Error('Revision must preserve the protected inputs')
  const last = new Map(s.tests.filter(t => t.stage === 'candidate').map(t => [t.path, t]))
  for (const guard of s.revisionGuards || []) {
    if (last.get(guard.path)?.sourceHash !== guard.sourceHash) throw Error('Required revision check must pass before approval: ' + guard.path)
  }
  for (const t of last.values()) {
    if (inconclusiveCheck(t)) throw Error('Candidate check is inconclusive because every test was skipped or TODO: ' + t.path)
    if (t.status !== 0 || t.receipt !== s.receipt || hash(readText(s.repo,t.path)) !== t.sourceHash) {
      throw Error('Candidate check must pass on current inputs before approval: ' + t.path)
    }
  }
}

export function candidateSnapshot(s, testPath) {
  phase(s, 'proposed')
  requireRepo(s)
  if (!/\.(c|m)?js$/.test(testPath)) throw Error('Choose a JavaScript test file')
  const sources = s.files.map(f => {
    if (readText(s.repo,f.path) !== f.text) throw Error('Stale preview: ' + f.path)
    return { path: f.path, text: s.changed.find(change => change.path === f.path)?.after ?? f.text }
  })
  const testSource = readText(s.repo, testPath)
  const guard = s.revisionGuards?.find(g => g.path === testPath)
  if (guard && hash(testSource) !== guard.sourceHash) throw Error('Stale revision test: ' + testPath)
  if (guard && s.changed.some(f => f.path === testPath)) throw Error('Revision must preserve the approved test source')
  if (!sources.some(f => f.path === testPath)) {
    const canonical = canonicalTarget(s.repo, testPath).normalize('NFC').toLowerCase()
    if (s.files.some(f => canonicalTarget(s.repo,f.path).normalize('NFC').toLowerCase() === canonical)) {
      throw Error('Use the selected spelling of this test filename')
    }
    sources.push({ path:testPath, text:testSource })
  }
  return { files:sources, digest:digestFiles(sources), sourceHash:hash(testSource) }
}

export function checkCandidate(store, id, testPath, allowed = false) {
  const s = store.get(id)
  phase(s, 'proposed')
  if (allowed !== true) return { status:0, output:present('Check the proposed bytes with ' + testPath + ' in a temporary copy. Add --allow-test to execute and require a pass before approval.') }
  const snapshot = candidateSnapshot(s,testPath)
  const run = { id:randomUUID(), path:testPath, stage:'candidate', receipt:s.receipt, digest:snapshot.digest,
    sourceHash:snapshot.sourceHash, started:now(), status:'started' }
  return {...testAndRecord(store, s, testPath, snapshot.files, run),runId:run.id}
}

export function runTest(store, id, testPath, allowed = false) {
  const s = store.get(id)
  phase(s,'applied')
  requireRepo(s)
  if (!s.files.some(f => f.path === testPath) || !/\.(c|m)?js$/.test(testPath)) throw Error('Choose a selected JavaScript test file')
  const description = 'Run Node test ' + testPath + ' on a temporary copy of the selected files (30 s limit).'
  if (allowed !== true) return { status: 0, output: present(description + '\nTest has not run. Add --allow-test to authorize this execution.') }
  const { files, digest } = captureTestSnapshot(s, testPath)
  const run = { id: randomUUID(), path: testPath, digest, started: now(), status: 'started' }
  const reviewed=s.files.map(f=>({path:f.path,text:s.changed.find(c=>c.path===f.path)?.after ?? f.text}))
  if (digest===digestFiles(reviewed)) run.receipt=s.receipt
  return testAndRecord(store, s, testPath, files, run)
}

export function testAndRecord(store, s, testPath, files, run) {
  const id = s.id
  store.transaction(() => {
    const current = store.get(id)
    phase(current,s.phase)
    requireProjectAction(store, current.repo, 'test.run')
    current.tests.push(run)
    record(current,'User authorized test ' + testPath)
    store.save(current)
  })
  const start = performance.now()
  const result = executeTestSnapshot(files,testPath)
  store.transaction(() => {
    const current = store.get(id)
    const saved = current.tests.find(t => t.id === run.id)
    Object.assign(saved,{status:result.status,output:result.output,ms:Math.round(performance.now() - start)})
    if (result.verification) saved.verification = result.verification
    if (run.revision && run.stage === 'candidate' && result.status !== 0) current.revisionBlocked = true
    if (run.revision && run.stage === 'revision-base' && current.phase === 'planning' && result.status !== 0) current.revisionBaseFailed = true
    observeLesson(store,current,{ type:'test', runId:run.id })
    store.save(current)
  })
  if (result.verification === 'incomplete') return {status:1,exitStatus:result.status,verification:'incomplete',
    output:present(result.output)+'\nVerification inconclusive: every reported test was skipped or TODO.'}
  return { status: result.status, output: present(result.output) }
}

export function viewSession(store, id) {
  const s = store.get(id)
  const lines = ['Session ' + s.id, 'Phase ' + s.phase, 'Repository ' + s.repo, 'Issue ' + s.issue,
    'Provider ' + s.provider + (s.model ? ' / ' + s.model : ' (deterministic simulation)'),
    'Inspected ' + s.files.map(f => f.path).join(', ')]
  if (s.redirectedFrom) lines.push('Redirected from ' + s.redirectedFrom)
  if (s.plan) lines.push('', 'Plan', ...s.plan.map((step,i) => (i + 1) + '. ' + step), '', ...s.patches,
    'Receipt ' + s.receipt, 'Proposal ' + s.proposalMs + ' ms; usage ' + JSON.stringify(s.usage))
  if (s.revisionOf) lines.push('Revision of ' + s.revisionOf + ' | source receipt ' + (s.parentReceipt || 'captured baseline'))
  if (s.revisionFeedback?.restartFromCaptured) {
    lines.push(s.revisionFeedback.failureObservedOn === 'capturedSource'
      ? 'Revision started from captured editable files. Checks were run on that source.'
      : 'Revision started from captured editable files. Failure evidence came from the preceding candidate.')
  }
  if (s.revisionFeedback?.review) lines.push('Revision diagnosis ' + JSON.stringify(s.revisionFeedback.review))
  if (s.revisionChild) lines.push('Revision child ' + s.revisionChild)
  if (s.revisionBlocked) lines.push('Failed revision candidate; approval is blocked.')
  let current
  try {
    requireRepo(s)
    current = s.files.map(f => ({ path: f.path, text: readText(s.repo,f.path) }))
    for (const f of s.changed || []) {
      const text = current.find(c => c.path === f.path).text
      const label = text === f.after ? 'matches proposed result' : text === f.before ? 'matches original' : 'has other changes'
      lines.push('Working file ' + f.path + ' — ' + label)
    }
  } catch (e) { lines.push('Workspace unavailable: ' + e.message) }
  for (const t of s.tests) {
    const scope = t.stage === 'candidate' ? 'proposal ' + t.receipt : current && digestFiles(current) === t.digest ? 'matches current inputs' : 'historical inputs'
    const type = t.stage === 'candidate' ? 'Candidate check ' : t.stage === 'revision-base' ? 'Revision baseline check ' : 'Test '
    lines.push(type + t.path + ' | ' + (t.status === 'started' ? 'started, completion unknown' : 'exit ' + t.status + ', ' + t.ms + ' ms') +
      (inconclusiveCheck(t) ? ' | inconclusive: all tests skipped or TODO' : '') + ' | ' + scope)
    if (t.output) lines.push(t.output)
  }
  if (s.lessonIds?.length) lines.push('Approved project lessons used: ' + s.lessonIds.join(', '))
  if (s.intent) lines.push('A previously authorized operation is pending. Use recover ' + s.id)
  return present(lines.join('\n'))
}
