import { hash, present } from './files.mjs'
import { reserveBoundModelCall } from './model-budget.mjs'
import { reflectFailedProcedure } from './providers.mjs'
import { sharedEvidence, testEvidence } from './test-evidence.mjs'
import { describeLessonEdit } from './lesson-edit.mjs'

export function lessonRevisionSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS failed_lesson_revisions (
    id TEXT PRIMARY KEY, lesson TEXT NOT NULL, sourceVersion INTEGER NOT NULL, sourceSha256 TEXT NOT NULL,
    epoch INTEGER NOT NULL, attempt TEXT NOT NULL, session TEXT NOT NULL, receipt TEXT NOT NULL,
    testRun TEXT NOT NULL, testPath TEXT NOT NULL, testSha256 TEXT NOT NULL, evidenceSha256 TEXT NOT NULL,
    model TEXT NOT NULL, status TEXT NOT NULL, guidance TEXT, usage TEXT, acceptedVersion INTEGER
  );
  CREATE INDEX IF NOT EXISTS failed_lesson_revision_history ON failed_lesson_revisions(lesson);
  CREATE TABLE IF NOT EXISTS failed_lesson_edits (revision TEXT PRIMARY KEY, detail TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS failed_lesson_trials (
    id TEXT PRIMARY KEY, revision TEXT NOT NULL, status TEXT NOT NULL, calls INTEGER NOT NULL DEFAULT 0, result TEXT
  );
  CREATE INDEX IF NOT EXISTS failed_lesson_trials_revision ON failed_lesson_trials(revision);`)
}

function ancestor(store,session) {
  const seen=new Set([session.id])
  let current=session
  while (current.revisionOf) {
    const parent=store.get(current.revisionOf)
    if (seen.has(parent.id) || parent.revisionChild!==current.id || parent.repo!==session.repo ||
        parent.directoryId!==session.directoryId) throw Error('Inconsistent lesson source lineage')
    seen.add(parent.id)
    current=parent
  }
  return current.id
}

function sourceEvidence(store,project,lesson,sessionId,testPath,runId) {
  const s=store.get(sessionId)
  if (hash(JSON.stringify([s.repo,s.directoryId]))!==project) throw Error('The evidence belongs to a different repository')
  if (s.changed?.some(f=>f.path===testPath)) throw Error('A candidate that changed the named test cannot supply lesson evidence')
  const exposure=store.db.prepare(`SELECT a.id AS attempt,v.version,v.sha256,v.guidance,l.path FROM lesson_attempts a
    JOIN lesson_attempt_selections x ON a.id=x.attempt JOIN project_lesson_versions v ON v.lesson=x.lesson AND v.version=x.version
    JOIN project_lessons l ON l.id=x.lesson WHERE a.candidate=? AND a.receipt=? AND a.provider IN ('ollama','deepseek')
    AND a.fallback=0 AND a.chat_calls>0 AND x.confirmed=1 AND x.lesson=? AND l.project=?`).get(s.id,s.receipt ?? '',lesson,project)
  if (!exposure) throw Error('No confirmed use of this lesson on this candidate receipt')
  const run=s.tests.findLast(t=>t.stage==='candidate' && t.path===testPath && t.receipt===s.receipt)
  if (runId!==undefined && run?.id!==runId) throw Error('A newer or different candidate check is present')
  if (!run || !Number.isInteger(run.status) || run.status===0 || !run.sourceHash || typeof run.output!=='string')
    throw Error('A completed failing candidate check is required for the named test and receipt')
  const evidence=testEvidence(run.output)
  if (!evidence.complete) throw Error('The failed check has no complete TAP assertion evidence')
  // A loader error, broken runner or timed-out test does not teach a project rule.
  const assertions=evidence.cases.filter(c=>c.passed || c.fields.some(([k,v])=>k==='code' && /^(?:'ERR_ASSERTION'|"ERR_ASSERTION"|ERR_ASSERTION)$/.test(v)))
  const visible=sharedEvidence({complete:true,cases:assertions},testPath,true)
  if (!visible.assertions) throw Error('The named check has no shareable failed assertions')
  const context={issue:s.issue.slice(0,360),path:exposure.path,previousGuidance:exposure.guidance,
    failedAssertions:visible.assertions,...(visible.passedCases ? {passedCases:visible.passedCases} : {})}
  const evidenceSha256=hash(JSON.stringify(context))
  // Re-running an identical check generates a new run ID. Its content and its
  // candidate remain the same, so it must not gain another model reservation.
  const id=hash(JSON.stringify([lesson,exposure.attempt,s.receipt,testPath,run.sourceHash,evidenceSha256]))
  return {id,lesson,sourceVersion:exposure.version,sourceSha256:exposure.sha256,attempt:exposure.attempt,
    session:s.id,receipt:s.receipt,testRun:run.id,testPath,testSha256:run.sourceHash,evidenceSha256,
    context,root:ancestor(store,s)}
}

function receipt(db,id) {
  return db.prepare(`SELECT r.*, json_extract(s.document,'$.model') AS sourceModel, e.detail FROM failed_lesson_revisions r
    JOIN sessions s ON s.id=r.session LEFT JOIN failed_lesson_edits e ON e.revision=r.id WHERE r.id=?`).get(id)
}

function output(row,json) {
  const {epoch,detail,...result}=row
  result.edit=detail ? JSON.parse(detail) : null
  result.usage=result.usage ? JSON.parse(result.usage) : null
  result.guidanceSha256=result.guidance ? hash(result.guidance) : null
  if (json) return JSON.stringify(result)
  return present(['Lesson revision '+result.id+' | '+result.status,
    'From lesson '+result.lesson+' version '+result.sourceVersion+' | SHA-256 '+result.sourceSha256,
    'Evidence '+result.evidenceSha256+' | session '+result.session+' | test '+JSON.stringify(result.testPath),
    ...(result.edit ? [describeLessonEdit(result.edit)] : []),
    ...(result.guidance ? [result.guidance] : []),
    ...(result.status==='proposed' ? ['To activate this wording, supply a verified trial or offline patch and independent tests with lessons accept-revision.'] : []),
    ...(result.acceptedVersion ? ['Accepted version '+result.acceptedVersion] : [])].join('\n'))
}

function checkActive(state,source,epoch) {
  if (state.state!=='active' || hash(state.guidance)!==source.sourceSha256 || (epoch!==undefined && state.epoch!==epoch))
    throw Error('The accepted lesson changed since the failed candidate used it')
}

function liveEvidence(store,project,last,active,runId) {
  checkActive(active(),last,last.epoch)
  const current=sourceEvidence(store,project,last.lesson,last.session,last.testPath,runId)
  if (current.id!==last.id) throw Error('The candidate test evidence changed')
}

export async function proposeFailedLesson(store,project,lesson,session,path,model,json,active,validate,runId) {
  const db=store.db
  const source=store.transaction(()=>{
    const checked=sourceEvidence(store,project,lesson,session,path,runId)
    const existing=receipt(db,checked.id)
    if (existing) return {existing}
    const current=active()
    checkActive(current,checked)
    return {...checked,epoch:current.epoch}
  })
  if (source.existing) return output(source.existing,json)
  let reserved=false
  const beforeChat=()=>store.transaction(()=>{
    if (receipt(db,source.id)) throw Object.assign(Error('Already requested'),{code:'duplicate-lesson-revision'})
    liveEvidence(store,project,source,active,runId)
    reserveBoundModelCall(store,source.root)
    db.prepare(`INSERT INTO failed_lesson_revisions(id,lesson,sourceVersion,sourceSha256,epoch,attempt,session,receipt,
      testRun,testPath,testSha256,evidenceSha256,model,status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'requested')`)
      .run(source.id,lesson,source.sourceVersion,source.sourceSha256,source.epoch,source.attempt,session,source.receipt,
        source.testRun,path,source.testSha256,source.evidenceSha256,model)
    reserved=true
  })
  try {
    const result=await reflectFailedProcedure(model,source.context,beforeChat,source.sourceVersion)
    const guidance=validate(result.guidance)
    const usage=JSON.stringify(Object.fromEntries(['inputTokens','outputTokens'].filter(k=>Number.isSafeInteger(result.usage[k])&&result.usage[k]>=0)
      .map(k=>[k,result.usage[k]])))
    return store.transaction(()=>{
      liveEvidence(store,project,source,active,runId)
      const status=hash(guidance)===source.sourceSha256 ? 'unchanged' : 'proposed'
      const updated=db.prepare("UPDATE failed_lesson_revisions SET guidance=?,usage=?,status=? WHERE id=? AND status='requested'")
        .run(guidance,usage,status,source.id)
      if (!updated.changes) throw Error('Lesson revision is no longer pending')
      db.prepare('INSERT INTO failed_lesson_edits VALUES(?,?)').run(source.id,JSON.stringify(result.edit))
      return output(receipt(db,source.id),json)
    })
  } catch (err) {
    if (err.code==='duplicate-lesson-revision') return output(receipt(db,source.id),json)
    // No repeated generation after an ambiguous send or a late reply. Failed
    // local-model lookup occurs before reservation and can safely be retried.
    if (reserved) db.prepare("UPDATE failed_lesson_revisions SET status='failed' WHERE id=? AND status='requested'").run(source.id)
    throw err
  }
}

export function pendingLesson(store,project,lesson,id,active) {
  const row=receipt(store.db,id)
  if (!row || row.lesson!==lesson) throw Error('Unknown revision for this lesson')
  const current=active()
  if (row.status!=='proposed') throw Error('Lesson revision is not pending: '+row.status)
  liveEvidence(store,project,row,()=>current)
  return row
}

export function acceptFailedLesson(store,project,lesson,id,json,active,activate,verifyTrial) {
  const db=store.db
  const ownedRow=()=>{
    const row=receipt(db,id)
    if (!row || row.lesson!==lesson) throw Error('Unknown revision for this lesson')
    active() // verifies project ownership even when returning a past receipt
    if (!['accepted','proposed'].includes(row.status)) throw Error('Lesson revision cannot be accepted in state '+row.status)
    return row
  }
  // Executable checks can take seconds. Do that work before taking a write
  // lock, then pin their exact inputs again inside the promotion transaction.
  const initial=ownedRow()
  if (initial.status==='proposed') liveEvidence(store,project,initial,active)
  const recheck=verifyTrial(initial)
  return store.transaction(()=>{
    const row=ownedRow()
    if (recheck) recheck(row)
    if (row.status==='accepted') return output(row,json)
    if (!recheck) throw Error('Independent patch and wording tests are required')
    liveEvidence(store,project,row,active)
    const version=activate(row)
    db.prepare("UPDATE failed_lesson_revisions SET status='accepted',acceptedVersion=? WHERE id=?").run(version,id)
    return output(receipt(db,id),json)
  })
}
