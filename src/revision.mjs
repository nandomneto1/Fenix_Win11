import { randomUUID } from 'node:crypto'
import { digestFiles, requireRepo, testAndRecord } from './core.mjs'
import {bindModelBudget,callLimit,modelCallBudget,previewModelBudget,withModelBudget} from './model-budget.mjs'
import { canonicalTarget, diff, hash, readText } from './files.mjs'
import { activeLessons, beginLessonAttempt } from './learning.mjs'
import { finishLessonAttempt } from './lesson-attempts.mjs'
import { propose, validateProposal } from './providers.mjs'
import { checkSyntax } from './syntax.mjs'
import { locateBranch } from './branch-probes.mjs'
import { preservesPassingCases, sharedEvidence, testEvidence } from './test-evidence.mjs'

const stamp = () => new Date().toISOString()
const targetedTest = name => /(?:^|\/)(?:tests?|__tests__)\//i.test(name) || /(?:^|[./_-])(?:test|spec)\.[cm]?[jt]sx?$/i.test(name)
const overlay = (files, changed = []) => files.map(f => ({
  path:f.path, text:changed.find(c => c.path === f.path)?.after ?? f.text
}))
const event = (s, message) => s.history.push({time:stamp(),event:message})

function verifyWorkspace(s, guards) {
  requireRepo(s)
  const base = s.phase === 'applied' ? overlay(s.files,s.changed) : s.files
  for (const f of base) if (readText(s.repo,f.path) !== f.text) throw Error('Stale revision base: ' + f.path)
  for (const g of guards) if (hash(readText(s.repo,g.path)) !== g.sourceHash) throw Error('Stale revision test: ' + g.path)
  return base
}

function guardList(s, named) {
  const pins = new Map((s.revisionGuards || []).map(g => [g.path,g.sourceHash]))
  // Prior candidate checks and previously authorized working tests are part of the contract.
  for (const run of s.tests) {
    if (run.stage === 'candidate' || s.phase === 'applied' || run.stage === 'revision-base') {
      if (!pins.has(run.path)) pins.set(run.path,run.sourceHash)
    }
  }
  if (!pins.has(named)) pins.set(named,undefined)
  if (pins.size > 16) throw Error('Revision supports up to 16 previously authorized checks')
  const aliases = new Map(s.files.map(f => [canonicalTarget(s.repo,f.path).normalize('NFC').toLowerCase(),f.path]))
  return Array.from(pins, ([path,pinned]) => {
    if (!/\.[cm]?js$/.test(path)) throw Error('Choose a JavaScript test file')
    const identity = canonicalTarget(s.repo,path).normalize('NFC').toLowerCase()
    if (aliases.has(identity) && aliases.get(identity) !== path) throw Error('Use the original spelling of the test path')
    aliases.set(identity,path)
    const sourceHash = hash(readText(s.repo,path))
    if (pinned && sourceHash !== pinned) throw Error('Stale revision test: ' + path)
    return {path,sourceHash}
  })
}

function checkSuite(store,s,guards,named,shared,compareCaptured = false,retainedFiles) {
  const base = verifyWorkspace(s,guards)
  const retained = (s.changed || []).filter(f => !s.revisionProtected.includes(f.path))
  const stripped = s.phase === 'proposed' && retained.length !== s.changed.length
  const files = retainedFiles ?? (s.phase === 'proposed' && !compareCaptured ? overlay(base,retained) : base)
  const feedback = []
  const results = []
  let passedCases
  let inconclusive = false
  const failed = []
  const runs = s.tests.map(t => t.id)
  for (const guard of guards) {
    const existing = files.find(f => f.path === guard.path)
    const source = readText(s.repo,guard.path)
    if (hash(source) !== guard.sourceHash || (existing && existing.text !== source)) throw Error('Revision must preserve the original test: ' + guard.path)
    const snapshot = existing ? files : [...files,{path:guard.path,text:source}]
    const stage = compareCaptured ? 'revision-comparison' : s.phase === 'proposed' && !stripped ? 'candidate' : 'revision-base'
    const run = {id:randomUUID(),path:guard.path,stage,
      revision:true,receipt:s.receipt,sourceHash:guard.sourceHash,digest:digestFiles(snapshot),status:'started',started:stamp()}
    const result = testAndRecord(store,s,guard.path,snapshot,run)
    const evidence = testEvidence(result.output)
    results.push({status:result.exitStatus ?? result.status,evidence})
    runs.push(run.id)
    const shareNamed = shared && guard.path === named
    if (result.verification === 'incomplete') {
      inconclusive = true
    } else if (result.status !== 0) {
      failed.push(run.id)
      const item = {status:result.status}
      if (existing) item.path = guard.path
      if (existing || shareNamed) Object.assign(item,sharedEvidence(evidence,existing ? undefined : guard.path,shareNamed))
      feedback.push(item)
    } else if (shareNamed) {
      passedCases = sharedEvidence(evidence,existing ? undefined : guard.path,true).passedCases
    }
  }
  const current = store.get(s.id)
  if (current.phase !== s.phase || current.receipt !== s.receipt || current.revisionChild ||
      JSON.stringify(current.revisionGuards) !== JSON.stringify(guards) ||
      JSON.stringify(current.tests.map(t => t.id)) !== JSON.stringify(runs)) {
    throw Error('Revision state changed concurrently while running checks. Resume the current session.')
  }
  verifyWorkspace(s,guards)
  return {files,base,feedback,failed,inconclusive,current,stripped,retained,results,passedCases}
}

function incompleteRevision(id,rounds) {
  return {id,status:'inconclusive',rounds,output:'A required check reported only skipped or TODO tests. Run it where its cases can execute.'}
}

function revisionInput(s,checked,round,failedStrategies,restartFiles,reuseCandidate) {
  const protectedTests = s.revisionProtected
  const revision = {round, failedChecks:checked.feedback, protectedTests}
  if (checked.passedCases) revision.passedCases = checked.passedCases
  if (failedStrategies.length) revision.failedStrategies = failedStrategies.map(step => ({
    ...step,sameReportedFailures:step.observationSignature === hash(JSON.stringify(checked.feedback))
  }))
  if (s.plan && !restartFiles && !reuseCandidate) revision.previousPlan = s.plan.join('\n').slice(0,800)
  if (s.patches && !reuseCandidate && (!restartFiles || failedStrategies.length)) revision.previousDiff = s.patches.filter((_,i) => !protectedTests.includes(s.changed[i].path)).join('\n').slice(0,restartFiles ? 800 : 2200)
  if (restartFiles) {
    revision.restartFromCaptured = true
    revision.failureObservedOn = 'capturedSource'
  }
  if (reuseCandidate) revision.failureObservedOn = 'retainedCandidate'
  return {issue:s.issue,files:restartFiles ?? checked.files,revision}
}

function sourceReference(evidence) {
  return evidence.sourceRef ?? {session:evidence.current.id,digest:digestFiles(evidence.files)}
}

function strictlyBetter(earlier,later) {
  return preservesPassingCases(later.results,earlier.results) && earlier.results.some((run,i)=>
    run.evidence.cases.some((c,n)=>c.type === 'test' && !c.ignored && c.passed && !later.results[i].evidence.cases[n].passed))
}

function recoverSource(store,s,ref,base) {
  // Rebuild from immutable selections/patches. A resumed request can protect
  // additional files; bytes that conflict with their current contract are ineligible.
  const origin = ancestor(store,s,ref.session)
  if (!origin || origin.files.length !== base.length || origin.files.some((f,i)=>f.path !== base[i].path)) return
  const changes = origin.changed ?? []
  const versions = [origin.files,overlay(origin.files,changes.filter(f=>!origin.revisionProtected?.includes(f.path))),overlay(origin.files,changes)]
  return versions.find(files=>digestFiles(files) === ref.digest &&
    files.every((f,i)=>!s.revisionProtected.includes(f.path) || f.text === base[i].text))
}

function ancestor(store,s,id) {
  const seen = new Set()
  let root = s
  while (root.revisionOf && root.id !== id) {
    if (seen.has(root.id)) throw Error('Invalid revision ancestry')
    seen.add(root.id)
    root = store.get(root.revisionOf)
    if (root.repo !== s.repo || root.directoryId !== s.directoryId) throw Error('Revision source belongs to a different checkout')
  }
  return !id || root.id === id ? root : undefined
}

function selectedTestContext(store,s,guards,files) {
  const root = ancestor(store,s)
  // Include whole files, in selection order. An approved edit from an older
  // session can change the working preimage; it is never original test context.
  const context = []
  let remaining = 8192
  for (const {path,text} of root.files) {
    const isTestSource = targetedTest(path) && /\.[cm]?[jt]sx?$/i.test(path) && !/(^|\/)(?:fixtures?|__fixtures__)(\/|$)/i.test(path)
    if (!isTestSource && !guards.some(g=>g.path === path)) continue
    if (!files.some(f=>f.path === path && f.text === text)) continue
    const size = Buffer.byteLength(path)+Buffer.byteLength(text)
    if (size > remaining) continue
    context.push({path,text})
    remaining -= size
    if (context.length === 2) break
  }
  return context
}

async function branchObservation(s,guards,named,checked) {
  const index = guards.findIndex(g=>g.path === named)
  const run = checked.results[index]
  if (run.status === 0 || !run.evidence.complete) return
  const source = readText(s.repo,named)
  if (hash(source) !== guards[index].sourceHash) throw Error('Stale revision test: ' + named)
  const selected = checked.files.some(f=>f.path === named)
  const report = sharedEvidence(run.evidence,selected ? undefined : named,true)
  const allowedNames = new Set(report.passedCases)
  for (const line of report.assertions.split('\n')) {
    if (line.startsWith('Failed case: ')) allowedNames.add(line.slice('Failed case: '.length))
  }
  if (!allowedNames.size) return
  const result = await locateBranch(checked.files,s.revisionProtected,named,source,run.evidence)
  if (!result) return
  const changedOutcomes = result.changedOutcomes.filter(row=>allowedNames.has(row.name))
    .map(({name,from,to})=>({name,from,to}))
  if (changedOutcomes.length) return {path:result.path,line:result.line,changedOutcomes}
}

function proposalData(input,result,base) {
  const {plan,changed:edits} = validateProposal(input,result.proposal)
  if (edits.some(f => input.revision.protectedTests.includes(f.path))) {
    throw Object.assign(Error('Revision cannot modify a protected test'),{code:'scope'})
  }
  const after = new Map(overlay(input.files,edits).map(f => [f.path,f.text]))
  const changed = base.filter(f => after.has(f.path) && f.text !== after.get(f.path))
    .map(f => ({path:f.path,before:f.text,after:after.get(f.path)}))
  if (!changed.length) throw Object.assign(Error('Revision has no net change against current workspace'),{code:'format'})
  checkSyntax(changed)
  return {plan,changed,patches:changed.map(diff),edits}
}

function assertCurrent(store,s,guards) {
  const current = store.get(s.id)
  if (hash(JSON.stringify(current)) !== hash(JSON.stringify(s))) throw Error('Revision state changed concurrently. Resume the current session.')
  store.checkPending(s)
  verifyWorkspace(s,guards)
}

function publish(store,s,checked,data,guards,{round,usage,ms,lessons,shareFailure,review,restartFromCaptured,evidence = checked,context,branchProbe,reuseCandidate,attempt}) {
  return store.transaction(() => {
    assertCurrent(store,s,guards)
    const child = {version:1,id:randomUUID(),repo:s.repo,directoryId:s.directoryId,issue:s.issue,files:checked.base,
      provider:s.provider,model:s.model,phase:'proposed',history:[],tests:[],plan:data.plan,changed:data.changed,patches:data.patches,syntaxChecked:true,
      proposalMs:ms,usage:usage || {},lessonIds:lessons.map(l => l.id),
      revisionOf:s.id,parentReceipt:s.receipt || null,revisionRound:round,revisionGuards:guards,revisionProtected:s.revisionProtected,
      revisionFeedback:{failedRuns:evidence.failed,failedRunSession:evidence.current.id,sharedNamedFailure:shareFailure === true,
        inputBase:sourceReference(evidence),
        ...(reuseCandidate ? {reusedCandidateSession:sourceReference(evidence).session,failureObservedOn:'retainedCandidate'} : {}),
        ...(context?.length ? {selectedTestPaths:context.map(f=>f.path)} : {}),...(branchProbe ? {branchProbe} : {}),
        ...(restartFromCaptured ? {restartFromCaptured:true,failureObservedOn:'capturedSource'} : {}),...(review ? {review} : {})}}
    child.receipt = hash(JSON.stringify([child.version,child.id,child.repo,child.issue,child.files,child.plan,child.changed,child.revisionOf,guards,child.revisionProtected]))
    event(child,'Saved revision for review and required all inherited checks')
    s.revisionChild = child.id
    event(s,'Saved revision child ' + child.id)
    store.save(s)
    store.save(child)
    finishLessonAttempt(store,attempt,'proposed',child)
    return child
  })
}

export async function reviseSession(store,id,testPath,options = {},generate = propose) {
  const limit = callLimit(options.maxModelCalls)
  const root = ancestor(store,store.get(id)).id
  const metered = (...args) => withModelBudget(store,root,()=>generate(...args))
  const result = await revise(store,id,testPath,options,metered,root,limit)
  const budget = options.allowTest === true ? modelCallBudget(store,root) : previewModelBudget(store,root,limit)
  if (budget) result.modelCalls = budget
  return result
}

async function revise(store,id,testPath,options,generate,root,modelLimit) {
  const value = options.maxRounds ?? 2
  if (!/^[1-3]$/.test(String(value))) throw Error('Choose --max-rounds 1, 2 or 3')
  const limit = Number(value)
  let s = store.get(id)
  if (!['planning','proposed','applied'].includes(s.phase)) throw Error('Revision requires a planning, proposed or applied session')
  if (s.revisionChild) throw Error('A revision child already exists. Resume ' + s.revisionChild)
  requireRepo(s)
  const guards = guardList(s,testPath)
  const explicit = options.protect ?? []
  if (!Array.isArray(explicit) || explicit.some(p => !s.files.some(f => f.path === p))) throw Error('--protect requires an exact selected path')
  const protectedPaths = s.files.filter(f => targetedTest(f.path) || guards.some(g => g.path === f.path) ||
    explicit.includes(f.path) || s.revisionProtected?.includes(f.path)).map(f => f.path)
  verifyWorkspace(s,guards)
  if (options.allowTest !== true) return {id,status:'preview',rounds:0,output:'Add --allow-test to run ' + guards.map(g => g.path).join(', ') + ' in temporary snapshots and request up to ' + limit + ' revisions.'}
  store.transaction(() => {
    assertCurrent(store,s,guards)
    bindModelBudget(store,root,modelLimit)
    s.revisionGuards = guards
    s.revisionProtected = protectedPaths
    if (s.phase === 'proposed' && s.changed.some(f => protectedPaths.includes(f.path))) {
      s.revisionBlocked = true
      event(s,'Discarded proposed changes to protected paths in the revision snapshot')
    }
    store.save(s)
  })
  let checked = checkSuite(store,s,guards,testPath,options.shareFailure === true)
  s = checked.current
  if (checked.inconclusive) return incompleteRevision(s.id,0)
  if (!checked.failed.length && checked.stripped && checked.retained.length) {
    const plan = ['Keep the checked implementation changes and restore the protected input files.']
    const data = {plan,changed:checked.retained,patches:checked.retained.map(diff)}
    checkSyntax(data.changed)
    const child = publish(store,s,checked,data,guards,{round:0,usage:{attempts:0},ms:0,lessons:[],shareFailure:options.shareFailure})
    checked = checkSuite(store,child,guards,testPath,options.shareFailure === true)
    s = checked.current
    if (checked.inconclusive) return incompleteRevision(s.id,0)
    if (!checked.failed.length) return {id:s.id,status:'passed',rounds:0,output:'Protected inputs restored. The retained changes passed every required check with a new receipt.'}
  }
  if (!checked.failed.length) return {id:s.id,status:'already-passing',rounds:0,
    output:s.revisionBlocked ? 'The preserved inputs pass. The earlier receipt remains blocked.' : 'All required checks passed on the starting snapshot.'}
  let correction
  const failedStrategies = []
  const captured = checked.base.filter(f => !s.revisionProtected.includes(f.path))
  let stalled = false
  let restarted = false
  let comparison
  let keepCapturedOnRetry = false
  let retained
  // If interrupted between publishing a child and recording its ranking,
  // its inputBase still identifies the exact bytes that led to that child.
  const prior = s.revisionFeedback
  const resumeRef = prior?.retainedBase ?? (!prior?.failedStrategy && prior?.inputBase)
  if (s.phase === 'proposed' && resumeRef && resumeRef.digest !== digestFiles(checked.files)) {
    const restored = recoverSource(store,s,resumeRef,checked.base)
    if (restored) {
      const replay = checkSuite(store,s,guards,testPath,options.shareFailure === true,true,restored)
      s = replay.current
      if (!replay.inconclusive && replay.failed.length && strictlyBetter(replay,checked)) {
        replay.sourceRef = resumeRef
        retained = replay
      }
    }
  }
  let located
  const context = options.useSelectedTests === true ? selectedTestContext(store,s,guards,checked.files) : undefined
  let last = 'A required check still fails.'
  for (let round = 1; round <= limit; round++) {
    const start = performance.now()
    const guidedRed = !correction && !retained && !checked.stripped && s.phase === 'proposed' &&
      ['lesson-edit','lesson-repair'].includes(s.usage?.method) && s.lessonIds?.length &&
      s.revisionFeedback?.failedStrategy && checked.feedback.some(check=>check.assertions) && activeLessons(store,s).length
    const differs = () => captured.some(f => checked.files.find(c => c.path === f.path).text !== f.text)
    let restart = keepCapturedOnRetry
    if (!retained && !restarted && (round === 1 || stalled) && differs()) {
      if (!comparison) {
        comparison = checkSuite(store,s,guards,testPath,options.shareFailure === true,true)
        s = comparison.current
      }
      if (!comparison.inconclusive && preservesPassingCases(checked.results,comparison.results)) {
        if (!comparison.failed.length) return {id:s.id,status:'already-passing',rounds:round-1,
          output:'The captured workspace passes every required check. The failing proposal remains blocked.'}
        // An equally scoring guided candidate may already implement part of
        // its procedure. Keep its tested bytes for a targeted correction.
        if (!guidedRed || !preservesPassingCases(comparison.results,checked.results)) {
          restart = true
          restarted = true
          keepCapturedOnRetry = round === 1
          correction = undefined
        }
      }
    }
    const evidence = retained ?? (restart ? comparison : checked)
    const input = revisionInput(s,evidence,round,failedStrategies,restart ? captured : undefined,Boolean(retained))
    if (guidedRed && evidence === checked) input.revision.repairGuidedCandidate = true
    if (round === 1 && options.useSelectedTests === true && options.shareFailure === true) {
      const probe = await branchObservation(s,guards,testPath,evidence)
      assertCurrent(store,s,guards)
      if (probe) located = {digest:digestFiles(evidence.files),probe}
    }
    if (located && located.digest === digestFiles(evidence.files)) input.revision.branchProbe = located.probe
    // When the user shared both kinds of evidence, try the shorter failing
    // examples first. A measured branch or an unsuccessful earlier attempt
    // is a reason to bring the selected regression examples into the repair.
    if (context?.length && (options.shareFailure !== true || round > 1 || input.revision.branchProbe)) {
      input.revision.selectedTestContext = context
    }
    const attempt=beginLessonAttempt(store,s,'revision',round)
    if (attempt.lessons.length) input.projectLessons=attempt.lessons
    let result, data
    try {
      result = await attempt.run(()=>generate(s.provider,s.model,structuredClone(input),correction))
      data = proposalData(input,result,checked.base)
    } catch (e) {
      if (e.code === 'model-budget') {
        finishLessonAttempt(store,attempt,'budget-exhausted')
        store.transaction(() => {
          assertCurrent(store,s,guards)
          event(s,'Stopped revision round '+round+' at the lineage model-call limit')
          s.history.at(-1).modelBudgetStop = {round,...(e.diagnosisUsage ? {diagnosisUsage:e.diagnosisUsage} : {})}
          store.save(s)
        })
        return {id:s.id,status:'budget-exhausted',rounds:round-1,output:'The lineage model-call budget was exhausted before the next request could be sent.'}
      }
      if (!result && !['incomplete','format','scope','syntax','search'].includes(e.code)) {
        finishLessonAttempt(store,attempt,'error')
        throw e
      }
      finishLessonAttempt(store,attempt,'declined')
      last = 'Declined revision: ' + e.message
      store.transaction(() => {
        assertCurrent(store,s,guards)
        event(s,last + (restart ? ' | captured-source retry' : '') + ' | usage ' + JSON.stringify(result?.usage ?? e.usage ?? {}))
        s.history.at(-1).lessonAttemptId=attempt.id
        s.history.at(-1).revisionAttempt = {round,code:e.code || 'invalid',usage:result?.usage ?? e.usage ?? {}}
        store.save(s)
      })
      const previousMethod = (result?.usage ?? e.usage)?.method
      if (['lesson-edit','lesson-repair'].includes(previousMethod)) {
        // Try the ordinary provider path from precisely the bytes that the
        // refused lesson-guided edit saw, within the original round limit.
        correction = {previousMethod}
        keepCapturedOnRetry = restart
        stalled = false
      } else {
        correction = {code:e.code || 'format',reason:e.message,proposal:result?.proposal,wire:result?.wire,review:result?.review ?? e.review ?? correction?.review}
        stalled = true
        // A following candidate-based attempt has a different preimage from a
        // declined clean-base proposal. Its wire reply cannot be reused safely.
        if (restart && !keepCapturedOnRetry) correction = undefined
      }
      continue
    }
    finishLessonAttempt(store,attempt,'unpublished')
    const child = publish(store,s,checked,data,guards,{round,usage:result.usage,ms:Math.round(performance.now()-start),attempt,
      lessons:result.usage?.projectLessonsSent === 0 ? [] : input.projectLessons || [],shareFailure:options.shareFailure,review:result.review,restartFromCaptured:restart,evidence,
      context:input.revision.selectedTestContext,branchProbe:input.revision.branchProbe,reuseCandidate:Boolean(retained)})
    keepCapturedOnRetry = false
    correction = undefined
    checked = checkSuite(store,child,guards,testPath,options.shareFailure === true)
    s = checked.current
    if (checked.inconclusive) return incompleteRevision(s.id,round)
    if (!checked.failed.length) return {id:s.id,status:'passed',rounds:round,output:'All required checks passed. Review this child and its receipt before approving.'}
    retained = strictlyBetter(evidence,checked) ? evidence : undefined
    const observationSignature = hash(JSON.stringify(checked.feedback))
    const strategy = {round, plan:data.plan.join(' ').slice(0,240), delta:data.edits.map(diff).join('\n').slice(0,800),
      observationSignature,unchangedFromBefore:observationSignature === hash(JSON.stringify(input.revision.failedChecks))}
    if (restart) strategy.restartFromCaptured = true
    stalled = strategy.unchangedFromBefore
    if (typeof result.review?.cause === 'string') strategy.cause = result.review.cause.slice(0,240)
    store.transaction(() => {
      assertCurrent(store,s,guards)
      s.revisionFeedback.failedStrategy = strategy
      if (retained) s.revisionFeedback.retainedBase = sourceReference(retained)
      store.save(s)
    })
    failedStrategies.push(strategy)
    if (failedStrategies.length > 2) failedStrategies.shift()
    last = retained ? 'A required check still fails. The earlier snapshot that preserved more passing cases was retained for the next revision.' : 'A required check still fails.'
  }
  return {id:s.id,status:'exhausted',rounds:limit,output:last}
}
