import { candidateSnapshot, executeTestSnapshot } from './core.mjs'
import { hash, present, readText } from './files.mjs'
import { pendingLesson } from './lesson-revision.mjs'
import { proposeLessonTrial } from './providers.mjs'
import { sharedEvidence, testEvidence } from './test-evidence.mjs'

export function compareTrialRuns(best,next) {
  const a=best.evidence, b=next.evidence
  const comparable=a.complete && b.complete && a.cases.length===b.cases.length &&
    a.cases.every((c,i)=>c.key===b.cases[i].key && c.type===b.cases[i].type && c.ignored===b.cases[i].ignored)
  const gained=[], lost=[]
  if (comparable) {
    for (const [i,c] of a.cases.entries()) {
      if (c.ignored || c.passed===b.cases[i].passed) continue
      if (c.passed) lost.push(c.name)
      else if (c.type==='test') gained.push(c.name)
    }
  }
  const improves=Boolean(comparable && gained.length && !lost.length && !(best.status===0 && next.status!==0))
  return {comparable,gained,lost,improves}
}

function trialSnapshot(store,row,testPath,path) {
  const session=store.get(row.session)
  if (session.receipt!==row.receipt || hash(readText(session.repo,row.testPath))!==row.testSha256) throw Error('Lesson evidence changed')
  if (testPath===path || path===row.testPath || session.revisionProtected?.includes(path) ||
      session.tests.some(t=>t.stage==='candidate' && t.path===path && t.receipt===row.receipt) ||
      session.changed.some(f=>f.path===testPath)) throw Error('The trial must preserve the selected test')
  const snap=candidateSnapshot(session,testPath)
  const file=snap.files.find(f=>f.path===path)
  if (!file || !session.files.some(f=>f.path===path)) throw Error('Lesson target is outside the selected source')
  return {snap,file,issue:session.issue}
}

function execute(snap,file,source,testPath) {
  const files=snap.files.map(f=>f.path===file.path ? {...f,text:source} : f)
  const {status,output}=executeTestSnapshot(files,testPath)
  const evidence=testEvidence(output)
  return {status,evidence}
}

function share(run,testPath) {
  const assertions=run.evidence.cases.filter(c=>c.passed || c.fields.some(([k,v])=>k==='code' && v.replaceAll(/['"]/g,'')==='ERR_ASSERTION'))
  return sharedEvidence({complete:run.evidence.complete,cases:assertions},testPath,true)
}

const render=(result,json)=>json ? JSON.stringify(result) :
  present('Lesson trial '+result.id+' | '+result.condition+' | '+result.status+' | passed '+result.passed+'/'+result.total+' | model calls '+result.calls)

export async function runLessonTrial(store,project,lesson,id,testPath,condition,active,json) {
  if (!['revised','previous','none'].includes(condition)) throw Error('Use revised, previous or none for the trial condition')
  const row=pendingLesson(store,project,lesson,id,active)
  const prior=active()
  const {snap,file,issue}=trialSnapshot(store,row,testPath,prior.path)
  const guidance={revised:row.guidance,previous:prior.guidance,none:null}[condition]
  const version={revised:row.sourceVersion+1,previous:row.sourceVersion,none:null}[condition]
  const guidanceSha256=guidance===null ? null : hash(guidance)
  const key=hash(JSON.stringify(['lesson-trial-v1',id,condition,snap.digest,testPath,row.model,guidanceSha256]))
  const db=store.db
  const existing=db.prepare('SELECT * FROM failed_lesson_trials WHERE id=?')
  const saved=existing.get(key)
  if (saved?.result) return render(JSON.parse(saved.result),json)
  if (saved) throw Error('Trial already reserved or interrupted after dispatch. Its model budget is locked.')
  const base=execute(snap,file,file.text,testPath)
  const liveCases=run=>run.evidence.cases.filter(c=>c.type==='test' && !c.ignored)
  if (!base.evidence.complete || !liveCases(base).length) throw Error('Trial requires complete active TAP cases')
  let feedback=share(base,testPath)
  if (base.status!==0 && !feedback.assertions) throw Error('Trial needs at least one shareable failed assertion')
  const checkLive=()=>{
    const again=pendingLesson(store,project,lesson,id,active)
    if (trialSnapshot(store,again,testPath,prior.path).snap.digest!==snap.digest) throw Error('Trial snapshot changed')
  }
  store.transaction(()=>{
    checkLive()
    db.prepare("INSERT INTO failed_lesson_trials(id,revision,status) VALUES(?,?,'running')").run(key,id)
  })
  const reserve=()=>store.transaction(()=>{
    checkLive()
    const spent=db.prepare('SELECT COALESCE(SUM(calls),0) AS n FROM failed_lesson_trials WHERE revision=?').get(id).n
    if (spent>=6 || !db.prepare("UPDATE failed_lesson_trials SET calls=calls+1 WHERE id=? AND calls<2 AND status='running'").run(key).changes)
      throw Error('Lesson trial model budget exhausted')
  })
  const attempts=[]
  let best=base, source=file.text, previous
  try {
    for (let round=1;round<=2 && best.status!==0;round++) {
      let proposed
      try {
        proposed=await proposeLessonTrial(row.model,{issue,file,guidance,feedback,previous},reserve)
      } catch (err) {
        if (!['incomplete','invalid','syntax','format','search','scope'].includes(err.code) && !(err instanceof SyntaxError)) throw err
        attempts.push({round,status:'invalid',reason:err.code ?? 'format'})
        continue
      }
      if (proposed.model!==row.model) throw Error('Unexpected model in trial response')
      const run=execute(snap,file,proposed.source,testPath)
      const comparison=compareTrialRuns(best,run)
      attempts.push({round,sourceSha256:hash(proposed.source),summary:proposed.summary,
        passed:liveCases(run).filter(c=>c.passed).length,exit:run.status,...comparison})
      if (comparison.improves) {best=run;source=proposed.source}
      if (best.status!==0 && round<2) {
        // A malformed run cannot replace the last usable source or its observations.
        const observed=share(run,testPath)
        if (comparison.comparable && observed.assertions) {previous=proposed;feedback=observed}
        else {previous=source===file.text ? undefined : {source};feedback=share(best,testPath)}
      }
    }
    const acceptedCandidate=source!==file.text
    const status=base.status===0 ? 'already-passing' : !acceptedCandidate ? 'retained' : best.status===0 ? 'verified' : 'partial'
    const result={id:key,revision:id,status,condition,model:row.model,version,guidanceSha256,
      path:file.path,testPath,testSha256:snap.sourceHash,snapshotSha256:snap.digest,baselineSha256:hash(file.text),
      source,sourceSha256:hash(source),attempts,calls:existing.get(key).calls,acceptedCandidate,
      passed:liveCases(best).filter(c=>c.passed).length,total:liveCases(best).length}
    store.transaction(()=>{
      checkLive()
      db.prepare('UPDATE failed_lesson_trials SET status=?,result=? WHERE id=?').run(status,JSON.stringify(result),key)
    })
    return render(result,json)
  } catch (err) {
    store.transaction(()=>{
      if (existing.get(key)?.calls===0) db.prepare('DELETE FROM failed_lesson_trials WHERE id=?').run(key)
      else db.prepare("UPDATE failed_lesson_trials SET status='interrupted' WHERE id=?").run(key)
    })
    throw err
  }
}

function savedTrial(store,row,id) {
  const saved=store.db.prepare('SELECT * FROM failed_lesson_trials WHERE id=? AND revision=?').get(id,row.id)
  if (saved?.status!=='verified' || !saved.result) throw Error('A verified trial of this pending revision is required')
  const trial=JSON.parse(saved.result)
  if (trial.condition!=='revised' || trial.guidanceSha256!==hash(row.guidance) || !trial.acceptedCandidate || trial.passed!==trial.total ||
      trial.sourceSha256!==hash(trial.source) || trial.model!==row.model) throw Error('The trial does not verify this wording')
  return trial
}

function verificationInputs(store,row,id,offline) {
  const trial=offline ?? savedTrial(store,row,id)
  const {snap,file}=trialSnapshot(store,row,trial.testPath,trial.path)
  if (!offline && snap.digest!==trial.snapshotSha256) throw Error('The trial inputs changed since verification')
  const session=store.get(row.session)
  const runs=session.tests.filter(run=>run.stage==='candidate' && run.receipt===row.receipt)
  const guards=new Map()
  for (const run of runs) {
    let guard=guards.get(run.path)
    if (!guard) {
      if (run.path===trial.path || session.changed.some(f=>f.path===run.path)) throw Error('The candidate changed a previously authorized test: '+run.path)
      guard={snap:run.path===trial.testPath ? snap : candidateSnapshot(session,run.path),runs:[]}
      guards.set(run.path,guard)
    }
    if (!Number.isInteger(run.status) || typeof run.output!=='string' || guard.snap.sourceHash!==run.sourceHash ||
        guard.snap.digest!==run.digest) throw Error('Previously authorized test inputs changed or its run is incomplete: '+run.path)
    guard.runs.push(run)
  }
  if (!guards.has(row.testPath)) throw Error('The original failed diagnostic is missing from this candidate')
  if (!guards.has(trial.testPath)) guards.set(trial.testPath,{snap,runs:[]})
  // The test records include their exact inputs and outcomes. An additional
  // authorized check arriving during replay must join the set before promotion.
  const fingerprint=hash(JSON.stringify([row.id,row.receipt,trial,snap.digest,runs]))
  return {trial,file,guards,fingerprint}
}

function requirePreserved(old,next,path) {
  const {comparable,lost}=compareTrialRuns(old,next)
  if (!comparable) throw Error('Previously authorized test has an incomplete or changed case population: '+path)
  if (lost.length || (old.status===0 && next.status!==0)) throw Error('Previously passing check regressed in '+path+
    (lost.length ? ' ('+lost.join(', ')+')' : ''))
}

export function verifyLessonTrial(store,row,id,offline) {
  const {trial,file,guards,fingerprint}=verificationInputs(store,row,id,offline)
  for (const [path,guard] of guards) {
    const baseline=execute(guard.snap,file,file.text,path)
    for (const run of guard.runs) requirePreserved({status:run.status,evidence:testEvidence(run.output)},baseline,path)
    const proposed=execute(guard.snap,file,trial.source,path)
    requirePreserved(baseline,proposed,path)
    if (path===trial.testPath && (proposed.status!==0 || !compareTrialRuns(baseline,proposed).improves))
      throw Error('The reviewed patch must fix the failed diagnostic')
  }
  const recheck=current=>{
    if (verificationInputs(store,current,id,offline).fingerprint!==fingerprint) throw Error('The authorized checks changed during trial verification')
  }
  recheck.source=trial.source
  return recheck
}
