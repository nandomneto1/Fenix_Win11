import fs from 'node:fs'
import {isDeepseekLessonModel} from './deepseek.mjs'
import { parseArgs } from 'node:util'
import { gitRoot, hash, present, readText } from './files.mjs'
import { readPromotionChecks, requireLessonPromotion } from './lesson-promotion.mjs'
import { checkLocation } from './store.mjs'
import { inconclusiveCheck } from './test-evidence.mjs'
import { createAttempt, ensureLessonVersion, lessonAuditSchema, versionHistory } from './lesson-attempts.mjs'
import { acceptFailedLesson, lessonRevisionSchema, proposeFailedLesson } from './lesson-revision.mjs'
import { runLessonTrial, verifyLessonTrial } from './lesson-trial.mjs'
import { describeLessonEdit } from './lesson-edit.mjs'
import { installDraftSkill } from './skills-cli.mjs'

// Automatic candidates start with these procedures. A user may request a
// local reflection or edit its text before deciding whether to activate it.
const procedures = Object.freeze({
  'test-failed': 'Review the selected test and its imports before changing the implementation. Reproduce the failure on the current inputs, keep the assertions intact and verify the candidate against them.',
  'test-passed': 'Include this previously passing test in the verification plan for related changes. Run it on the new candidate. A prior pass covers only the earlier inputs and assertions.',
  'revision-verified': 'On a related change, reproduce the earlier failure and run the same behavioral check against the new candidate before approving it. Review the previous code change to identify the condition the check covered.',
  'proposal-syntax': 'Check delimiter balance and surrounding declarations after each edit. Verify that the complete changed module parses before proposing the fix.',
  'proposal-search': 'Copy a short, unique search span from the selected file. Check that the span occurs exactly once before writing the replacement.',
  'proposal-scope': 'Check that each proposed edit belongs to the selected paths. If another file is necessary, leave its edit out and explain the missing context in the plan.',
  'proposal-format': 'Use the requested proposal fields and keep the plan concise. Represent every change as a search span and its replacement.',
  'proposal-incomplete': 'Keep the plan short and split the fix into the smallest meaningful edits that fit in the response. Preserve enough room to finish the proposal.',
  'proposal-invalid': 'Before returning the proposal, check each changed path and search span against the supplied files, and verify that applying every edit yields the intended result.'
})

function schema(db) {
  lessonAuditSchema(db)
  lessonRevisionSchema(db)
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_lessons (
      id TEXT PRIMARY KEY, project TEXT NOT NULL, kind TEXT NOT NULL, path TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','active','retired')),
      accepted_after INTEGER NOT NULL DEFAULT 0, UNIQUE(project,kind,path)
    );
    CREATE TABLE IF NOT EXISTS project_lesson_events (
      seq INTEGER PRIMARY KEY, lesson TEXT, session TEXT, token TEXT UNIQUE,
      event TEXT NOT NULL, recorded TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS project_lesson_event_history ON project_lesson_events(lesson,seq);
    CREATE TABLE IF NOT EXISTS project_lesson_drafts (
      lesson TEXT PRIMARY KEY, guidance TEXT NOT NULL, author TEXT NOT NULL,
      model TEXT, usage TEXT, basis TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS lesson_wording_evaluations (
      lesson TEXT NOT NULL, evaluationSha256 TEXT NOT NULL, receipt TEXT NOT NULL,
      PRIMARY KEY(lesson,evaluationSha256)
    );
  `)
}

const projectKey = (repo, directoryId) => hash(JSON.stringify([repo, directoryId]))
const timestamp = () => new Date().toISOString()

function observation(s, event) {
  if (event.type === 'revision-applied') {
    if (s.phase !== 'applied' || !s.revisionOf || !s.revisionFeedback?.failedRuns?.length || !s.revisionGuards?.length) return
    const last = new Map(s.tests.filter(t => t.stage === 'candidate' && t.receipt === s.receipt).map(t => [t.path,t]))
    if (!s.revisionGuards.every(g => last.get(g.path)?.status === 0 && !inconclusiveCheck(last.get(g.path)) && last.get(g.path)?.sourceHash === g.sourceHash)) return
    const source = s.changed.find(f => !s.revisionGuards.some(g => g.path === f.path))
    if (!source) return
    return {kind:'revision-verified',path:source.path,key:s.receipt,event:'reviewed revision passed required checks and was applied'}
  }
  if (event.type === 'test') {
    const run = s.tests.find(r => r.id === event.runId)
    if (!run || run.stage === 'revision-comparison' || !Number.isInteger(run.status) || inconclusiveCheck(run) || !s.files.some(f => f.path === run.path)) return
    const outcome = run.status === 0 ? 'passed' : 'failed'
    return { kind: 'test-' + outcome, path: run.path, key: run.id,
      event: (run.stage === 'candidate' ? 'candidate' : run.stage === 'revision-base' ? 'revision baseline' : 'working') + ' test ' + outcome + ' (exit ' + run.status + ')' }
  }
  if (event.type !== 'proposal-rejected' || !/^[a-f0-9]{64}$/.test(event.key ?? '')) return
  const kind = 'proposal-' + event.code
  if (!Object.hasOwn(procedures, kind)) return
  // A rejection often doesn't identify a trustworthy offending filename. Scope
  // it to the first source file the user selected, or the first selected path.
  const anchor = s.files.find(f => /\.[cm]?[jt]sx?$/i.test(f.path) && !/(^|\/)(tests?|__tests__)\/|[.-](test|spec)\./i.test(f.path)) ?? s.files[0]
  if (!anchor) return
  return { kind, path: anchor.path, key: event.key, event: 'validator rejected ' + event.code }
}

export function observeLesson(store, session, event) {
  const evidence = observation(session, event)
  if (!evidence) return
  const db = store.db
  const save = () => {
    schema(db)
    const project = projectKey(session.repo, session.directoryId)
    const id = hash(JSON.stringify([project, evidence.kind, evidence.path])).slice(0, 32)
    const token = hash(JSON.stringify([session.id, evidence.kind, evidence.key]))
    // A forgotten observation retains just its opaque replay token. A retry
    // cannot reconstruct a forgotten lesson. A genuinely new event can.
    const added = db.prepare('INSERT OR IGNORE INTO project_lesson_events(lesson,session,token,event,recorded) VALUES(?,?,?,?,?)')
      .run(id, session.id, token, evidence.event, timestamp())
    if (added.changes) {
      db.prepare("INSERT OR IGNORE INTO project_lessons(id,project,kind,path,state) VALUES(?,?,?,?,'pending')")
        .run(id, project, evidence.kind, evidence.path)
    }
  }
  if (db.isTransaction) save()
  else store.transaction(save)
}

export function activeLessons(store, session) {
  const db = store.db
  schema(db)
  if (!session.files.length) return []
  // Approval records the newest session row present at that moment. This
  // avoids timestamp ties and prevents an old session from learning retroactively.
  const paths = session.files.map(f => f.path)
  const slots = paths.map(() => '?').join(',')
  const rows = db.prepare(`
    SELECT l.id,l.kind,l.path,d.guidance FROM project_lessons l JOIN sessions s ON s.id=?
    LEFT JOIN project_lesson_drafts d ON d.lesson=l.id
    WHERE l.project=? AND l.state='active' AND l.accepted_after<s.rowid AND l.path IN (${slots})
    ORDER BY (SELECT MAX(seq) FROM project_lesson_events WHERE lesson=l.id AND event='accepted') DESC,l.id
    LIMIT 3`).all(session.id, projectKey(session.repo, session.directoryId), ...paths)
  return rows.filter(r => Object.hasOwn(procedures, r.kind)).map(r => ({ ...r, guidance: r.guidance ?? procedures[r.kind] }))
}

export function beginLessonAttempt(store,session,stage,round) {
  return store.transaction(()=>createAttempt(store,session,stage,round,activeLessons(store,session)))
}

function audit(db, id, event) {
  db.prepare('INSERT INTO project_lesson_events(lesson,event,recorded) VALUES(?,?,?)').run(id, event, timestamp())
}

function checkedGuidance(text) {
  if (typeof text !== 'string' || !text.trim() || text.length > 600 || !text.isWellFormed() ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}`]/u.test(text)) throw Error('Use a single plain-text procedure of 1 to 600 characters')
  return text.trim()
}

function getLesson(db, project, id) {
  const row = db.prepare('SELECT * FROM project_lessons WHERE project=? AND id=?').get(project, id)
  if (!row) throw Error('Unknown lesson for this repository')
  return row
}

function requireDraftable(row) {
  if (row.state === 'active') throw Error('Retire this active lesson before revising it')
}

function needsPromotionChecks(db,row) {
  const versions=db.prepare('SELECT sha256 FROM project_lesson_versions WHERE lesson=?').all(row.id)
  const draft=db.prepare('SELECT guidance FROM project_lesson_drafts WHERE lesson=?').get(row.id)
  if (!draft || draft.guidance===procedures[row.kind]) return false
  const sha=hash(draft.guidance)
  return !versions.some(v=>v.sha256===sha)
}

function revision(db, id) {
  return db.prepare('SELECT COALESCE(MAX(seq),0) AS revision FROM project_lesson_events WHERE lesson=?').get(id).revision
}

function reflectionContext(store, row) {
  const events = store.db.prepare('SELECT seq,session,event FROM project_lesson_events WHERE lesson=? AND session IS NOT NULL ORDER BY seq DESC LIMIT 2').all(row.id)
  const evidence = events.map(e => {
    const s = store.get(e.session)
    if (projectKey(s.repo, s.directoryId) !== row.project) throw Error('Lesson source does not belong to this repository')
    const record = { outcome: e.event, issue: s.issue.slice(0, 360), selectedPaths: s.files.slice(0, 8).map(f => f.path) }
    // Only formerly approved worktree patches are eligible context. Candidate
    // checks and model rejection events disclose no proposed diff at all.
    if (e.event.startsWith('working test ') && Array.isArray(s.patches)) {
      record.reviewedChange = s.patches.slice(0, 2).map(patch => patch.split('\n')
        .filter(line => /^[-+]/.test(line)).slice(0, 8).map(line => line.slice(0, 140)).join('\n').slice(0, 480))
    }
    if (row.kind === 'revision-verified' && s.revisionOf) {
      const origin = store.get(s.revisionFeedback.failedRunSession ?? s.revisionOf)
      if (projectKey(origin.repo,origin.directoryId) !== row.project) throw Error('Revision source does not belong to this repository')
      const hasFailure = origin.tests.some(t => s.revisionFeedback.failedRuns.includes(t.id) && Number.isInteger(t.status) && t.status !== 0)
      const index = s.changed.findIndex(f => f.path === row.path)
      if (hasFailure && index >= 0) {
        record.checkTransition = 'Failed on the source used for diagnosis and passed on the reviewed revision.'
        record.reviewedChange = s.patches[index].split('\n').filter(line => /^[-+](?![-+])/.test(line)).slice(0,8)
          .map(line => line.slice(0,140)).join('\n').slice(0,480)
      }
    }
    return record
  })
  return { kind: row.kind, path: row.path, procedure: procedures[row.kind], evidence }
}

function replaceDraft(store, row, guidance, author, model, usage, basis) {
  const db = store.db
  const text = checkedGuidance(guidance)
  db.prepare('INSERT OR REPLACE INTO project_lesson_drafts VALUES(?,?,?,?,?,?)')
    .run(row.id, text, author, model, usage && JSON.stringify(usage), basis)
  db.prepare("UPDATE project_lessons SET state='pending' WHERE id=?").run(row.id)
  audit(db, row.id, 'drafted by ' + author + ' | digest ' + hash(text))
  return present('Pending lesson ' + row.id + '\n' + text + '\nReview with lessons show, then activate with lessons accept --checks <review.json>.')
}

const guidanceAuthor=model=>isDeepseekLessonModel(model)?'DeepSeek API':'local model'

function activateGuidance(store,id,guidance,model,usage,evidenceSha256,options={}) {
  const db=store.db
  replaceDraft(store,{id},guidance,options.author ?? guidanceAuthor(model),model,usage,evidenceSha256)
  const version=ensureLessonVersion(db,id,guidance,options.version)
  const {newest}=db.prepare('SELECT COALESCE(MAX(rowid),0) AS newest FROM sessions').get()
  db.prepare("UPDATE project_lessons SET state='active',accepted_after=? WHERE id=?").run(newest,id)
  audit(db,id,'accepted')
  return version
}

/**
 * Persist a local model's evaluated wording and keep the previous version on record.
 * The trusted caller authenticates the model transcript and scores both platforms.
 * Pass {verified:true, model, priorVersion, priorSha256, guidance, evidenceSha256,
 * evaluationSha256, checks, usage:{inputTokens,outputTokens}}. The two evidence digests
 * identify the diagnostic shown to the model and the completed comparison.
 * Returns the immutable acceptance receipt, including its id and acceptedVersion.
 * Replaying it after retirement returns the historical receipt without reactivation.
 */
export function acceptWordingEvaluation(store,repoArg,id,evaluation) {
  const {verified,model,priorVersion,priorSha256,guidance,evidenceSha256,evaluationSha256,usage}=evaluation ?? {}
  const digest=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value)
  if (verified!==true || !Number.isSafeInteger(priorVersion) || priorVersion<1 ||
      ![priorSha256,evidenceSha256,evaluationSha256].every(digest) || typeof model!=='string' ||
      !/^[a-z\d][a-z\d_.:/-]{0,126}$/i.test(model) || /cloud/i.test(model)) throw Error('A verified local wording evaluation is required')
  if (![usage?.inputTokens,usage?.outputTokens].every(n=>Number.isSafeInteger(n) && n>=0)) throw Error('Invalid model token counts')
  if (checkedGuidance(guidance)!==guidance || hash(guidance)===priorSha256) throw Error('The evaluated wording must be a new exact lesson')
  const repo=gitRoot(repoArg)
  checkLocation(repo)
  const stat=fs.statSync(repo,{bigint:true})
  const project=projectKey(repo,stat.dev+'/'+stat.ino)
  const usageRecord={inputTokens:usage.inputTokens,outputTokens:usage.outputTokens}
  const record={lesson:id,status:'accepted',sourceVersion:priorVersion,sourceSha256:priorSha256,acceptedVersion:priorVersion+1,
    guidance,guidanceSha256:hash(guidance),model,author:guidanceAuthor(model),evidenceSha256,evaluationSha256,usage:usageRecord}
  const db=store.db
  const validate=()=>{
    schema(db)
    const lesson=getLesson(db,project,id)
    const existing=db.prepare('SELECT receipt FROM lesson_wording_evaluations WHERE lesson=? AND evaluationSha256=?').get(id,evaluationSha256)
    if (existing) {
      const prior=JSON.parse(existing.receipt)
      if (Object.entries(record).some(([key,value])=>JSON.stringify(prior[key])!==JSON.stringify(value))) throw Error('The evaluation digest is bound to a different approval')
      return prior
    }
    const current=db.prepare('SELECT guidance FROM project_lesson_drafts WHERE lesson=?').get(id)?.guidance ?? procedures[lesson.kind]
    const last=db.prepare('SELECT version,sha256,guidance FROM project_lesson_versions WHERE lesson=? ORDER BY version DESC LIMIT 1').get(id)
    if (lesson.state!=='active' || last?.version!==priorVersion || last.sha256!==priorSha256 ||
        current!==last.guidance || hash(current)!==priorSha256) throw Error('The active lesson no longer matches the evaluated prior version')
    return {path:lesson.path}
  }
  const before=store.transaction(validate)
  if (before.status==='accepted') return before
  const patch=readText(repo,before.path)
  const assessment=requireLessonPromotion(patch,guidance,evaluation.checks)
  const receipt={id:hash(JSON.stringify([record,assessment])),...record,assessment}
  return store.transaction(()=>{
    const current=validate()
    if (current.status==='accepted') return current
    if (readText(repo,current.path)!==patch) throw Error('The reviewed patch changed during evaluation')
    const version=activateGuidance(store,id,guidance,model,usageRecord,evidenceSha256)
    if (version!==receipt.acceptedVersion) throw Error('The wording is already recorded as a prior version')
    db.prepare('INSERT INTO lesson_wording_evaluations VALUES(?,?,?)').run(id,evaluationSha256,JSON.stringify(receipt))
    audit(db,id,'wording evaluation '+evaluationSha256+' | '+model+' | version '+priorVersion+' to '+version)
    audit(db,id,'promotion checks '+JSON.stringify(assessment))
    return receipt
  })
}

// Promote an independently reviewed, offline publication on its original
// lesson. Unpromoted experiment numbers are never inserted as active versions.
export function acceptOfflineLesson(store,repoArg,id,evaluation) {
  const {sourceVersion,sourceSha256,version,guidance,author,path,source,checks,evaluationSha256}=evaluation
  if (!Number.isSafeInteger(sourceVersion) || sourceVersion<1 || !Number.isSafeInteger(version) || version<=sourceVersion ||
      ![sourceSha256,evaluationSha256,evaluation.assessmentSha256].every(x=>typeof x==='string' && /^[a-f0-9]{64}$/.test(x)) ||
      typeof author!=='string' || !/^[a-z0-9 _.-]{1,80}$/i.test(author) || !author.trim() ||
      typeof source!=='string' || !source.length || checkedGuidance(guidance)!==guidance ||
      !Array.isArray(checks) || !checks.length) throw Error('Invalid offline lesson publication')
  const repo=gitRoot(repoArg)
  checkLocation(repo)
  const stat=fs.statSync(repo,{bigint:true}),project=projectKey(repo,stat.dev+'/'+stat.ino)
  const db=store.db
  const record={lesson:id,status:'accepted',sourceVersion,sourceSha256,acceptedVersion:version,guidance,
    guidanceSha256:hash(guidance),author,path,patchSourceSha256:hash(source),evaluationSha256,
    checksSha256:hash(JSON.stringify(checks)),assessmentSha256:evaluation.assessmentSha256,modelCalls:0}
  const validate=()=>{
    schema(db)
    const lesson=getLesson(db,project,id)
    if(lesson.path!==path) throw Error('Reviewed patch belongs to another lesson target')
    const existing=db.prepare('SELECT receipt FROM lesson_wording_evaluations WHERE lesson=? AND evaluationSha256=?').get(id,evaluationSha256)
    if(existing){
      const prior=JSON.parse(existing.receipt)
      if(Object.keys(record).some(k=>record[k]!==prior[k])) throw Error('Offline evaluation already bound to another publication')
      return prior
    }
    const last=db.prepare('SELECT version,sha256 FROM project_lesson_versions WHERE lesson=? ORDER BY version DESC LIMIT 1').get(id)
    const draft=db.prepare('SELECT guidance FROM project_lesson_drafts WHERE lesson=?').get(id)
    if(lesson.state!=='active' || last?.version!==sourceVersion || last.sha256!==sourceSha256 ||
        hash(draft?.guidance ?? procedures[lesson.kind])!==sourceSha256) throw Error('Active lesson changed before offline promotion')
    return {epoch:revision(db,id)}
  }
  const before=store.transaction(validate)
  if(before.status==='accepted') return before
  const grades=checks.map(batch=>requireLessonPromotion(source,guidance,batch))
  const assessmentSha256=hash(JSON.stringify(grades))
  if(assessmentSha256!==record.assessmentSha256) throw Error('Independent patch and wording grades differ from the publication evidence')
  const receipt={id:hash(JSON.stringify(record)),...record}
  return store.transaction(()=>{
    const current=validate()
    if(current.status==='accepted') return current
    if(current.epoch!==before.epoch) throw Error('Active lesson changed during offline evaluation')
    activateGuidance(store,id,guidance,null,null,evaluationSha256,{author,version})
    db.prepare('INSERT INTO lesson_wording_evaluations VALUES(?,?,?)').run(id,evaluationSha256,JSON.stringify(receipt))
    audit(db,id,'offline promotion '+evaluationSha256+' | '+author+' | version '+sourceVersion+' to '+version+' | patch and wording '+assessmentSha256)
    return receipt
  })
}

// An explicit restore into a new checkout must authenticate the source receipt,
// re-run its checks, and create a checkout-scoped identity. Never move a lesson
// or its historical events from a different repository into the new scope.
export function restoreOfflinePublication(store,repoArg,{kind,publication,trustedId,targetSha256,source,checks}) {
  const {id:origin,...record}=publication
  if (origin!==trustedId || hash(JSON.stringify(record))!==origin || record.status!=='accepted' ||
      !Object.hasOwn(procedures,kind) || !Number.isSafeInteger(record.acceptedVersion) || record.acceptedVersion<1 ||
      checkedGuidance(record.guidance)!==record.guidance || hash(record.guidance)!==record.guidanceSha256 ||
      !Array.isArray(checks) || !checks.length || hash(JSON.stringify(checks))!==record.checksSha256 ||
      hash(source)!==record.patchSourceSha256) throw Error('Invalid source publication')
  const repo=gitRoot(repoArg)
  checkLocation(repo)
  const identity=()=>{const stat=fs.statSync(repo,{bigint:true});return projectKey(repo,stat.dev+'/'+stat.ino)}
  const project=identity(),id=hash(JSON.stringify([project,kind,record.path])).slice(0,32)
  const verifyTarget=()=>{
    if(identity()!==project || hash(readText(repo,record.path))!==targetSha256) throw Error('Restore target changed')
  }
  verifyTarget()
  const grades=checks.map(batch=>requireLessonPromotion(source,record.guidance,batch))
  if(hash(JSON.stringify(grades))!==record.assessmentSha256) throw Error('Publication grades changed during restore')
  const db=store.db
  return store.transaction(()=>{
    verifyTarget()
    schema(db)
    const existing=db.prepare('SELECT id,state FROM project_lessons WHERE project=? AND kind=? AND path=?').get(project,kind,record.path)
    if(existing) {
      const active=db.prepare(`SELECT d.basis,v.version,v.sha256 FROM project_lesson_drafts d
        JOIN project_lesson_versions v ON v.lesson=d.lesson AND v.guidance=d.guidance WHERE d.lesson=?`).get(id)
      if(existing.id===id && existing.state==='active' && active?.basis===origin &&
          active.version===record.acceptedVersion && active.sha256===record.guidanceSha256) return id
      throw Error('An existing project lesson conflicts with the requested restore')
    }
    db.prepare("INSERT INTO project_lessons(id,project,kind,path,state) VALUES(?,?,?,?,'pending')").run(id,project,kind,record.path)
    activateGuidance(store,id,record.guidance,null,null,origin,{version:record.acceptedVersion,author:record.author})
    audit(db,id,'restored from publication '+origin+' | source lesson '+record.lesson+' | independent assessment '+record.assessmentSha256)
    return id
  })
}

async function reflectDraft(store, project, id, model, reflect) {
  const snapshot = store.transaction(() => {
    const row = getLesson(store.db, project, id)
    requireDraftable(row)
    return { revision: revision(store.db, id), context: reflectionContext(store, row) }
  })
  const generate = reflect ?? (await import('./providers.mjs')).reflectProcedure
  const result = await generate(model, structuredClone(snapshot.context))
  const usage = Object.fromEntries(['inputTokens','outputTokens','serverMs'].flatMap(k =>
    Number.isFinite(result.usage?.[k]) && result.usage[k] >= 0 ? [[k, result.usage[k]]] : []))
  return store.transaction(() => {
    const row = getLesson(store.db, project, id)
    requireDraftable(row)
    if (revision(store.db, id) !== snapshot.revision) throw Error('Lesson changed during reflection. Review the current lesson before retrying.')
    return replaceDraft(store, row, result.guidance, guidanceAuthor(model), model, usage, hash(JSON.stringify(snapshot.context)))
  })
}

const usage = 'lessons list <repo> | lessons show|retire|forget <repo> <id> | lessons accept <repo> <id> [--checks <review.json>] | lessons reflect <repo> <id> --model <local-model> | lessons edit <repo> <id> --text <procedure> | lessons revise-failed <repo> <id> <candidate-session> <test-path> --share-failure --model <local-model> [--json] [--run <test-run-id>] | lessons trial-revision <repo> <id> <revision-id> <test-path> --condition revised|previous|none --allow-test --share-failure [--json] | lessons accept-revision <repo> <id> <revision-id> (--after-trial <trial-id> | --patch <repo-relative-file>) --checks <review.json> [--json]'

function failedLessonAction(store,project,id,action,args) {
  const db=store.db
  const active=()=>{
    const row=getLesson(db,project,id)
    const draft=db.prepare('SELECT guidance FROM project_lesson_drafts WHERE lesson=?').get(id)
    const {epoch}=db.prepare("SELECT MAX(seq) AS epoch FROM project_lesson_events WHERE lesson=? AND event='accepted'").get(id)
    return {...row,guidance:draft?.guidance ?? procedures[row.kind],epoch}
  }
  const options={json:{type:'boolean'}}
  if (action==='revise-failed') Object.assign(options,{model:{type:'string'},'share-failure':{type:'boolean'},run:{type:'string'}})
  if (action==='trial-revision') Object.assign(options,{condition:{type:'string'},'allow-test':{type:'boolean'},'share-failure':{type:'boolean'}})
  if (action==='accept-revision') Object.assign(options,{'after-trial':{type:'string'},patch:{type:'string'},checks:{type:'string'}})
  const {positionals,values,tokens}=parseArgs({args,options,allowPositionals:true,tokens:true})
  const flags=tokens.filter(t=>t.kind==='option').map(t=>t.name)
  if (flags.length!==new Set(flags).size || positionals.some(p=>!p.trim())) throw Error('Usage: '+usage)
  if (action==='revise-failed') {
    if (positionals.length!==2 || !values.model?.trim() || !values['share-failure'] || (values.run!==undefined && !values.run.trim()))
      throw Error('Usage: '+usage)
    return proposeFailedLesson(store,project,id,...positionals,values.model,values.json,active,checkedGuidance,values.run)
  }
  if (action==='trial-revision') {
    if (positionals.length!==2 || !['revised','previous','none'].includes(values.condition) || !values['allow-test'] || !values['share-failure']) throw Error('Usage: '+usage)
    return runLessonTrial(store,project,id,positionals[0],positionals[1],values.condition,active,values.json)
  }
  const trial=values['after-trial']
  if (positionals.length!==1 || (trial!==undefined && !trial.trim()) || (values.patch!==undefined && (!values.patch.trim() || trial))) throw Error('Usage: '+usage)
  return acceptFailedLesson(store,project,id,positionals[0],values.json,active,
    row=>activateGuidance(store,id,row.guidance,row.model,JSON.parse(row.usage),row.evidenceSha256),
    row=>{
      if (row.status==='accepted' && !trial && !values.patch && !values.checks) return
      if (!trial && !values.patch) throw Error('Supply a verified trial with --after-trial or an offline candidate with --patch, plus --checks <review.json>.')
      const repo=store.get(row.session).repo
      const offline=values.patch && {source:readText(repo,values.patch),path:active().path,testPath:row.testPath}
      const recheck=verifyLessonTrial(store,row,trial,offline)
      const assessment=requireLessonPromotion(recheck.source,row.guidance,readPromotionChecks(values.checks))
      return current=>{
        recheck(current)
        if (offline && readText(repo,values.patch)!==offline.source) throw Error('The offline patch changed during evaluation')
        if (current.status!=='accepted') audit(db,id,'promotion checks '+JSON.stringify(assessment))
      }
    })
}

export function lessonCommand(store, args, reflect) {
  if (!args.length || (args.length === 1 && args[0] === '--help')) return usage + '\nlessons install-skill <repo> <id> --name <skill-name>'
  const [action, repoArg, id, option, value] = args
  const lengths = { list: 2, show: 3, accept: 3, retire: 3, forget: 3, reflect: 5, edit: 5, 'install-skill': 5 }
  const failedAction=['revise-failed','trial-revision','accept-revision'].includes(action)
  const checkedAccept=action==='accept' && args.length===5 && option==='--checks' && Boolean(value?.trim())
  if ((!failedAction && !checkedAccept && (!Object.hasOwn(lengths, action) || args.length !== lengths[action])) || !repoArg ||
      (action !== 'list' && !/^[a-f0-9]{32}$/.test(id)) ||
      (action === 'reflect' && (option !== '--model' || !value?.trim())) || (action === 'edit' && option !== '--text') ||
      (action === 'install-skill' && option !== '--name')) {
    throw Error('Usage: ' + usage)
  }
  const repo = gitRoot(repoArg)
  checkLocation(repo)
  const stat = fs.statSync(repo, { bigint: true })
  const project = projectKey(repo, stat.dev + '/' + stat.ino)
  const db = store.db
  schema(db)
  if (failedAction) return failedLessonAction(store,project,id,action,args.slice(3))
  if (action === 'install-skill') {
    const source = store.transaction(() => {
      const lesson = getLesson(db, project, id)
      if (lesson.state !== 'active') throw Error('Choose an active, reviewed project lesson.')
      const guidance = db.prepare('SELECT guidance FROM project_lesson_drafts WHERE lesson=?').get(id)?.guidance ?? procedures[lesson.kind]
      const version = ensureLessonVersion(db, id, guidance)
      return { guidance, version, sha256: hash(guidance) }
    })
    const body = `# Procedure\n\n${source.guidance}\n\nSource: project lesson ${id}, version ${source.version}, SHA-256 ${source.sha256}.`
    const name = installDraftSkill(value, body, 'Procedure from an approved project lesson.')
    return `Installed ${name} as an inactive Skill. Review it with skills show ${name}.`
  }
  if (action === 'reflect') return reflectDraft(store, project, id, value, reflect)
  if (action === 'list') {
    const rows = db.prepare(`SELECT l.*, (SELECT COUNT(*) FROM project_lesson_events e
      WHERE e.lesson=l.id AND e.session IS NOT NULL) AS observations
      FROM project_lessons l WHERE project=? ORDER BY state,kind,path`).all(project)
    return rows.length ? present(rows.map(row =>
      row.id + ' ' + row.state + ' ' + row.kind + ' ' + JSON.stringify(row.path) + ' | observations ' + row.observations
    ).join('\n')) : 'No lessons for this repository.'
  }
  let reviewed
  if (action==='accept') {
    const row=getLesson(db,project,id)
    if (row.state!=='active' && (checkedAccept || needsPromotionChecks(db,row))) {
      const checks=readPromotionChecks(value)
      const guidance=db.prepare('SELECT guidance FROM project_lesson_drafts WHERE lesson=?').get(id)?.guidance ?? procedures[row.kind]
      const patch=readText(repo,row.path)
      reviewed={epoch:revision(db,id),assessment:requireLessonPromotion(patch,guidance,checks)}
    }
  }
  return store.transaction(() => {
    const row = getLesson(db, project, id)
    if (action==='accept' && row.state!=='active') {
      const changed=needsPromotionChecks(db,row)
      if (changed && !reviewed) throw Error('Independent patch and wording tests are required')
      if (reviewed) {
        const wording=db.prepare('SELECT guidance FROM project_lesson_drafts WHERE lesson=?').get(id)?.guidance ?? procedures[row.kind]
        if (revision(db,id)!==reviewed.epoch || hash(wording)!==reviewed.assessment.wording.subjectSha256 ||
            hash(readText(repo,row.path))!==reviewed.assessment.patch.subjectSha256) throw Error('The lesson or patch changed during promotion checks')
        audit(db,id,'promotion checks '+JSON.stringify(reviewed.assessment))
      }
    }
    if (action === 'edit') {
      requireDraftable(row)
      return replaceDraft(store, row, value, 'user', null, null, 'manual')
    }
    if (action === 'show') {
      const events = db.prepare('SELECT event,session,recorded FROM project_lesson_events WHERE lesson=? ORDER BY seq').all(id)
      const draft = db.prepare('SELECT * FROM project_lesson_drafts WHERE lesson=?').get(id)
      if (row.state==='active') ensureLessonVersion(db,id,draft?.guidance ?? procedures[row.kind])
      const versions=versionHistory(store,id)
      const revisions=db.prepare(`SELECT r.*,e.detail FROM failed_lesson_revisions r LEFT JOIN failed_lesson_edits e
        ON e.revision=r.id WHERE r.lesson=? ORDER BY r.rowid`).all(id)
      return present([id + ' ' + row.state + ' ' + row.kind + ' ' + JSON.stringify(row.path), draft?.guidance ?? procedures[row.kind],
        ...(draft ? ['Author ' + draft.author + (draft.model ? ' / ' + draft.model + ' | usage ' + draft.usage + ' | evidence digest ' + draft.basis : '')] : []),
        ...events.map(e => e.recorded + ' ' + e.event + (e.session ? ' | session ' + e.session : '')),
        ...versions.flatMap(v=>['Version '+v.version+' | SHA-256 '+v.sha256+' | '+v.guidance,
          ...v.uses.map(u=>'  Attempt '+u.attempt+' | '+u.outcome+' | '+u.verification)]),
        ...revisions.flatMap(r=>['Lesson revision '+r.id+' | '+r.status+' | from version '+r.sourceVersion+
          ' | '+r.model+' | candidate '+r.session+' | '+JSON.stringify(r.testPath)+' | evidence '+r.evidenceSha256,
          ...(r.detail ? [describeLessonEdit(JSON.parse(r.detail))] : []),
          ...(r.guidance ? [r.guidance] : [])])].join('\n'))
    }
    if (action === 'forget') {
      // Discard path, status, evidence and human decisions. The unlinked
      // receipt exists exclusively for exactly-once processing of old events.
      db.prepare("UPDATE project_lesson_events SET lesson=NULL,session=NULL,event='forgotten',recorded='' WHERE lesson=? AND token IS NOT NULL").run(id)
      db.prepare('DELETE FROM project_lesson_events WHERE lesson=?').run(id)
      db.prepare('DELETE FROM project_lesson_drafts WHERE lesson=?').run(id)
      db.prepare('DELETE FROM lesson_wording_evaluations WHERE lesson=?').run(id)
      db.prepare('DELETE FROM failed_lesson_edits WHERE revision IN (SELECT id FROM failed_lesson_revisions WHERE lesson=?)').run(id)
      db.prepare('DELETE FROM failed_lesson_trials WHERE revision IN (SELECT id FROM failed_lesson_revisions WHERE lesson=?)').run(id)
      db.prepare('DELETE FROM failed_lesson_revisions WHERE lesson=?').run(id)
      db.prepare('DELETE FROM lesson_attempt_selections WHERE lesson=?').run(id)
      db.prepare('DELETE FROM project_lesson_versions WHERE lesson=?').run(id)
      db.prepare('DELETE FROM project_lessons WHERE id=?').run(id)
      return 'Forgot lesson ' + id
    }
    const next = action === 'accept' ? 'active' : 'retired'
    if (row.state === next) return 'Lesson already ' + next + ' ' + id
    if (next === 'active' && row.kind.startsWith('test-')) {
      // An explicit decision to use newer test guidance supersedes an active
      // opposite outcome for this test. Both decisions remain inspectable.
      const other = db.prepare("SELECT id FROM project_lessons WHERE project=? AND path=? AND id!=? AND kind LIKE 'test-%' AND state='active'").get(project, row.path, id)
      if (other) {
        db.prepare("UPDATE project_lessons SET state='retired' WHERE id=?").run(other.id)
        audit(db, other.id, 'retired on acceptance of ' + id)
      }
    }
    const cutoff = db.prepare('SELECT COALESCE(MAX(rowid),0) AS newest FROM sessions').get().newest
    if (next==='active') {
      const draft=db.prepare('SELECT guidance FROM project_lesson_drafts WHERE lesson=?').get(id)
      ensureLessonVersion(db,id,draft?.guidance ?? procedures[row.kind])
    }
    db.prepare('UPDATE project_lessons SET state=?,accepted_after=? WHERE id=?').run(next, cutoff, id)
    audit(db, id, next === 'active' ? 'accepted' : 'retired')
    return 'Lesson ' + next + ' ' + id
  })
}
