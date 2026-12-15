import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { hash } from './files.mjs'
import { inconclusiveCheck } from './test-evidence.mjs'

const inFlight = new AsyncLocalStorage()

export function lessonAuditSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_lesson_versions (
      lesson TEXT NOT NULL, version INTEGER NOT NULL, sha256 TEXT NOT NULL, guidance TEXT NOT NULL,
      PRIMARY KEY(lesson,version), UNIQUE(lesson,sha256)
    );
    CREATE TABLE IF NOT EXISTS lesson_attempts (
      id TEXT PRIMARY KEY, session TEXT NOT NULL, stage TEXT NOT NULL, round INTEGER NOT NULL,
      outcome TEXT NOT NULL DEFAULT 'unfinished', candidate TEXT, receipt TEXT,
      provider TEXT NOT NULL, chat_calls INTEGER NOT NULL DEFAULT 0, fallback INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS lesson_attempts_session ON lesson_attempts(session);
    CREATE INDEX IF NOT EXISTS lesson_attempts_candidate ON lesson_attempts(candidate);
    CREATE TABLE IF NOT EXISTS lesson_attempt_selections (
      attempt TEXT NOT NULL, lesson TEXT NOT NULL, version INTEGER NOT NULL,
      confirmed INTEGER NOT NULL DEFAULT 0, first_use INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(attempt,lesson)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS first_lesson_version_use
      ON lesson_attempt_selections(lesson,version) WHERE first_use=1;
  `)
}

// Call inside the same write transaction as acceptance or attempt creation.
export function ensureLessonVersion(db,id,guidance,publishedVersion) {
  const digest=hash(guidance)
  const previous=db.prepare('SELECT version FROM project_lesson_versions WHERE lesson=? AND sha256=?').get(id,digest)
  if (previous) {
    if (publishedVersion!==undefined && publishedVersion!==previous.version) throw Error('Wording already recorded under another version')
    return previous.version
  }
  const {next}=db.prepare('SELECT COALESCE(MAX(version),0)+1 AS next FROM project_lesson_versions WHERE lesson=?').get(id)
  const version=publishedVersion ?? next
  if (!Number.isSafeInteger(version) || version<next) throw Error('Published version must advance the lesson history')
  db.prepare('INSERT INTO project_lesson_versions VALUES(?,?,?,?)').run(id,version,digest,guidance)
  return version
}

export function createAttempt(store,session,stage,round,lessons) {
  const id=randomUUID(), db=store.db
  db.prepare('INSERT INTO lesson_attempts(id,session,stage,round,provider) VALUES(?,?,?,?,?)')
    .run(id,session.id,stage,round,session.provider)
  for (const l of lessons) {
    const version=ensureLessonVersion(db,l.id,l.guidance)
    db.prepare('INSERT INTO lesson_attempt_selections(attempt,lesson,version) VALUES(?,?,?)').run(id,l.id,version)
  }
  return {id,lessons,run:fn=>inFlight.run({store,id,lessons},fn)}
}

// A successful HTTP response acknowledges delivery even if its JSON/edit later
// fails validation. A disconnected request with no acknowledgement stays unknown.
export function confirmLessonChat(sent,fallback) {
  const call=inFlight.getStore()
  if (!call) return
  const {store,id,lessons}=call, db=store.db
  store.transaction(()=>{
    db.prepare('UPDATE lesson_attempts SET chat_calls=chat_calls+1,fallback=MAX(fallback,?) WHERE id=?')
      .run(fallback ? 1 : 0,id)
    for (const l of lessons) {
      if (!sent.some(s=>s.path===l.path && s.guidance===l.guidance)) continue
      db.prepare(`UPDATE lesson_attempt_selections AS s SET confirmed=1,first_use=NOT EXISTS (
        SELECT 1 FROM lesson_attempt_selections seen WHERE seen.lesson=s.lesson AND seen.version=s.version AND seen.confirmed=1
      ) WHERE attempt=? AND lesson=? AND confirmed=0`).run(id,l.id)
    }
  })
}

export function finishLessonAttempt(store,attempt,outcome,candidate) {
  if (!attempt) return
  store.db.prepare("UPDATE lesson_attempts SET outcome=?,candidate=?,receipt=? WHERE id=? AND outcome IN ('unfinished','unpublished')")
    .run(outcome,candidate?.id ?? null,candidate?.receipt ?? null,attempt.id)
}

function verification(store,attempt) {
  if (!attempt.candidate) return 'not-tested'
  const node=store.get(attempt.candidate)
  const runs=node.tests.filter(t=>t.receipt===attempt.receipt && (!t.stage || t.stage==='candidate' || t.stage==='working'))
  if (!runs.length) return 'not-tested'
  // A failed protected revision check blocks this receipt permanently. Manual
  // rechecks otherwise follow approval's last run per authorized test path.
  const failed=t=>Number.isInteger(t.status) && t.status!==0
  if (runs.some(t=>t.stage==='candidate' && t.revision && failed(t))) return 'failed'
  const latest=new Map(runs.map(t=>[t.path,t]))
  const results=[...latest.values()]
  if (results.some(failed)) return 'failed'
  const candidates=new Map(runs.filter(t=>t.stage==='candidate').map(t=>[t.path,t]))
  if (results.some(t=>!Number.isInteger(t.status) || inconclusiveCheck(t)) ||
      node.revisionGuards?.some(g=>candidates.get(g.path)?.sourceHash!==g.sourceHash || inconclusiveCheck(candidates.get(g.path)))) return 'incomplete'
  return 'passed'
}

export function lessonAttemptsFor(store,session) {
  const db=store.db
  // Trace opens a read-only store, including databases made by earlier releases.
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='lesson_attempts'").get()) return null
  const rows=db.prepare('SELECT * FROM lesson_attempts WHERE session=? ORDER BY rowid').all(session.id)
  if (!rows.length && (session.lessonIds || session.usage || session.history.some(h=>h.event?.startsWith('Declined'))) &&
      !db.prepare('SELECT 1 FROM lesson_attempts WHERE candidate=?').get(session.id)) return null
  const refs=db.prepare(`SELECT s.lesson AS id,s.version,v.sha256,s.first_use AS firstUse FROM lesson_attempt_selections s
    JOIN project_lesson_versions v ON s.lesson=v.lesson AND s.version=v.version
    WHERE s.attempt=? AND (s.confirmed=1 OR ?=1) ORDER BY s.rowid`)
  return rows.map(r=>{
    const preview=r.stage==='context-preview'
    const entries=refs.all(r.id,Number(preview))
    return {id:r.id,stage:r.stage,round:r.round,outcome:r.outcome,
      delivery:r.chat_calls ? 'accepted' : preview || r.outcome==='budget-exhausted' ? 'not-sent' : r.provider==='fixture' ? 'simulated' : 'unconfirmed',
      chatCalls:r.chat_calls,fallback:Boolean(r.fallback),candidate:r.candidate,verification:verification(store,r),
      ...(preview ? {selectedLessons:entries.map(({id,version,sha256})=>({id,version,sha256}))} : {}),
      lessons:preview ? [] : entries.map(l=>({...l,firstUse:Boolean(l.firstUse)}))}
  })
}

export function confirmedCandidateLessons(store,session) {
  const db=store.db
  if (!session.receipt || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='lesson_attempts'").get()) return null
  const row=db.prepare(`SELECT count(s.lesson) AS n FROM lesson_attempts a LEFT JOIN lesson_attempt_selections s
    ON s.attempt=a.id AND s.confirmed=1 WHERE a.candidate=? AND a.receipt=? GROUP BY a.id`).get(session.id,session.receipt)
  return row?.n ?? null
}

export function versionHistory(store,id) {
  const db=store.db
  const versions=db.prepare('SELECT version,sha256,guidance FROM project_lesson_versions WHERE lesson=? ORDER BY version').all(id)
  return versions.map(v=>{
    const uses=db.prepare(`SELECT a.* FROM lesson_attempt_selections s JOIN lesson_attempts a ON a.id=s.attempt
      WHERE s.lesson=? AND s.version=? AND s.confirmed=1 ORDER BY a.rowid`).all(id,v.version)
    return {...v,uses:uses.map(a=>({attempt:a.id,outcome:a.outcome,verification:verification(store,a)}))}
  })
}
