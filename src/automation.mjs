import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { parseArgs } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { captureTestSnapshot, executeTestSnapshot } from './core.mjs'
import { hash, present, readText } from './files.mjs'
import { requireProjectAction } from './project-policy.mjs'

const help = [
  'issuework automation add <session> --at <ISO timestamp with UTC offset>',
  'issuework automation add <session> --every <duration: 10s, 5m, 2h or 1d>',
  'issuework automation add <session> --daily <HH:MM> --tz <IANA zone, e.g. Europe/Paris>',
  'Append --test <selected-test> --allow-test to schedule that exact snapshot.',
  'issuework automation list',
  'issuework automation history [job] [--limit <1-500>]',
  'issuework automation incidents [job] [--limit <1-500>] [--json]',
  'issuework automation reactivate <paused-job> [--daily <HH:MM> --tz <IANA zone> | --every <duration>]',
  'issuework automation cancel <job>',
  'issuework automation run-due',
  'issuework automation worker',
  'issuework automation start | status | stop',
  'Start the background scheduler to keep processing after closing this terminal.',
].join('\n')

function init(store) {
  store.db.exec([
    'CREATE TABLE IF NOT EXISTS automation_jobs (' +
      'id TEXT PRIMARY KEY, session_id TEXT NOT NULL, repo TEXT NOT NULL, identity TEXT NOT NULL,' +
      ' test_path TEXT, snapshot TEXT, interval_ms INTEGER, next_at INTEGER, state TEXT NOT NULL,' +
      ' active_slot INTEGER, active_until INTEGER)',
    'CREATE INDEX IF NOT EXISTS automation_due ON automation_jobs(state,next_at)',
    'CREATE TABLE IF NOT EXISTS automation_daily (job_id TEXT PRIMARY KEY, wall_time TEXT NOT NULL, zone TEXT NOT NULL)',
    'CREATE TABLE IF NOT EXISTS automation_runs (' +
      'job_id TEXT NOT NULL, slot INTEGER NOT NULL, started INTEGER NOT NULL, finished INTEGER,' +
      ' status TEXT NOT NULL, report TEXT NOT NULL, PRIMARY KEY(job_id,slot))',
    'CREATE TABLE IF NOT EXISTS automation_incidents (' +
      'id INTEGER PRIMARY KEY, job_id TEXT NOT NULL, cause TEXT NOT NULL, signature TEXT NOT NULL,' +
      ' first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, occurrences INTEGER NOT NULL,' +
      ' first_slot INTEGER NOT NULL, last_slot INTEGER NOT NULL, closed_at INTEGER, closure TEXT)',
    'CREATE UNIQUE INDEX IF NOT EXISTS automation_open_incident ON automation_incidents(job_id) WHERE closed_at IS NULL',
    'CREATE INDEX IF NOT EXISTS automation_incident_history ON automation_incidents(job_id,id)',
  ].join(';'))
}

function duration(value) {
  const match = /^([1-9]\d*)(s|m|h|d)$/.exec(value)
  if (!match) throw Error('Use a positive interval such as 30s, 15m, 2h or 1d')
  const ms = Number(match[1]) * { s: 1000, m: 60000, h: 3600000, d: 86400000 }[match[2]]
  if (!Number.isSafeInteger(ms) || !Number.isFinite(new Date(Date.now()+ms).getTime())) {
    throw Error('Interval exceeds the supported date range')
  }
  return ms
}

function timestamp(value) {
  const match = /^(\d{4}-\d\d-\d\d)T(\d\d):(\d\d)(?::(\d\d)(?:\.\d{1,3})?)?(Z|[+-]\d\d:\d\d)$/i.exec(value)
  const ms = Date.parse(value)
  if (!match || !Number.isFinite(ms) || Number(match[2]) > 23 || Number(match[3]) > 59
    || Number(match[4] ?? 0) > 59 || new Date(match[1] + 'T00:00:00Z').toISOString().slice(0,10) !== match[1]) {
    throw Error('Use a valid ISO date and time with Z or an explicit UTC offset')
  }
  return ms
}

function dailyRule(time, zone) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw Error('Use a daily time in 24-hour HH:MM format')
  if (typeof zone !== 'string' || !/^[A-Za-z][A-Za-z0-9_+./-]*$/.test(zone)) throw Error('Choose a named IANA time zone with --tz')
  try {
    return { time, zone: new Intl.DateTimeFormat('en',{timeZone:zone}).resolvedOptions().timeZone }
  } catch { throw Error('Unknown IANA time zone: '+zone) }
}

function localDate(ms, zone) {
  return Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO(zone).toPlainDate()
}

function dailyInstant(day, time, zone) {
  // Temporal's compatible policy chooses the earlier fold and advances a gap by its size.
  return day.toPlainDateTime(time).toZonedDateTime(zone,{disambiguation:'compatible'}).epochMilliseconds
}

function firstDaily(after, time, zone) {
  const day = localDate(after,zone)
  const today = dailyInstant(day,time,zone)
  return today > after ? today : dailyInstant(day.add({days:1}),time,zone)
}

function displayTime(ms) {
  const date = new Date(ms)
  return Number.isFinite(date.getTime()) ? date.toISOString() : String(ms)
}

function createJob(store, sessionId, options) {
  if ([options.at,options.every,options.daily].filter(v => v !== undefined).length !== 1) {
    throw Error('Select exactly one of --at, --every or --daily')
  }
  if (options.daily === undefined && options.tz !== undefined) throw Error('--tz requires --daily')
  if (Boolean(options.test !== undefined) !== (options['allow-test'] === true)) {
    throw Error('A scheduled test requires both --test <selected-test> and --allow-test')
  }
  const interval = options.every === undefined ? null : duration(options.every)
  const daily = options.daily === undefined ? null : dailyRule(options.daily,options.tz)
  const now = Date.now()
  const next = daily ? firstDaily(now,daily.time,daily.zone) : interval === null ? timestamp(options.at) : now + interval
  const id = randomUUID()
  store.transaction(() => {
    const s = store.get(sessionId)
    if (options.test !== undefined) requireProjectAction(store, s.repo, 'test.run')
    const digest = options.test === undefined ? null : captureTestSnapshot(s, options.test).digest
    store.db.prepare('INSERT INTO automation_jobs ' +
      '(id,session_id,repo,identity,test_path,snapshot,interval_ms,next_at,state) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id,s.id,s.repo,s.directoryId,options.test ?? null,digest,interval,next,'scheduled')
    if (daily) store.db.prepare('INSERT INTO automation_daily VALUES (?,?,?)').run(id,daily.time,daily.zone)
  })
  return 'Job ' + id + '\nNext due ' + new Date(next).toISOString() +
    '\n' + (options.test === undefined ? 'Read-only session review' : 'Authorized snapshot test ' + options.test) +
    '\nRun issuework automation start for background processing or automation worker in this terminal.'
}

function reactivate(store, id, options) {
  return store.transaction(() => {
    const job = store.db.prepare(jobsWithCalendar + 'WHERE j.id=?').get(id)
    if (!job || job.state !== 'paused' || job.active_slot !== null) throw Error('Choose a paused automation with no reserved execution')
    const session = store.get(job.session_id)
    verifyIdentity(job,session)
    if (job.test_path !== null && captureTestSnapshot(session,job.test_path).digest !== job.snapshot) {
      throw Error('Authorized test snapshot changed. Create a new job to grant the new inputs.')
    }
    const latest = store.db.prepare('SELECT max(slot) AS slot FROM automation_runs WHERE job_id=?').get(id).slot
    const after = Math.max(Date.now(),latest ?? -Infinity)
    let next, interval = job.interval_ms
    if (job.wall_time !== null) {
      if (options.every !== undefined || (options.daily === undefined) !== (options.tz === undefined)) {
        throw Error('Repair a daily job with --daily HH:MM and --tz IANA together')
      }
      const daily = dailyRule(options.daily ?? job.wall_time,options.tz ?? job.zone)
      next = firstDaily(after,daily.time,daily.zone)
      store.db.prepare('UPDATE automation_daily SET wall_time=?,zone=? WHERE job_id=?').run(daily.time,daily.zone,id)
    } else {
      if (job.interval_ms === null || options.daily !== undefined || options.tz !== undefined) throw Error('Choose a paused recurring job with its original schedule type')
      if (options.every !== undefined) interval = duration(options.every)
      next = advance({...job,interval_ms:interval,next_at:after},after).next
    }
    store.db.prepare("UPDATE automation_jobs SET state='scheduled',next_at=?,interval_ms=? WHERE id=?").run(next,interval,id)
    // Validation allows a fresh future occurrence. The next observed execution
    // records recovery; reactivation itself proves only that the schedule computes.
    return 'Reactivated '+id+'\nNext due '+displayTime(next)
  })
}

function verifyIdentity(job, s) {
  if (s.repo !== job.repo || s.directoryId !== job.identity || fs.realpathSync.native(s.repo) !== s.repo) {
    throw Error('Repository identity changed')
  }
  const stat = fs.statSync(s.repo, { bigint: true })
  if (!stat.isDirectory() || stat.dev + '/' + stat.ino !== job.identity) throw Error('Repository identity changed')
}

function review(store, job, session) {
  verifyIdentity(job, session)
  const hashes = []
  const files = session.files.map(file => {
    const change = session.changed?.find(f => f.path === file.path)
    try {
      const current = readText(session.repo, file.path)
      hashes.push([file.path, hash(current)])
      let expected = file.text
      if (session.phase === 'applied' && change) expected = change.after
      const intent = session.intent?.find(f => f.path === file.path)
      if (intent && (current === intent.before || current === intent.after)) {
        return { path: file.path, state: current === intent.after ? 'pending, target present' : 'pending, preimage present' }
      }
      return { path: file.path, state: current === expected ? 'matches' : 'drift' }
    } catch (e) {
      return { path: file.path, state: 'unavailable', reason: e.message }
    }
  })
  const digest = hashes.length === files.length ? hash(JSON.stringify(hashes)) : null
  const test = session.tests.at(-1)
  const latest = store.db.prepare('SELECT r.status,r.started,j.test_path,j.snapshot ' +
    'FROM automation_runs r JOIN automation_jobs j ON j.id=r.job_id ' +
    'WHERE j.session_id=? AND j.test_path IS NOT NULL ORDER BY r.rowid DESC LIMIT 1').get(session.id)
  const patches = (session.changed ?? []).map((f,i) => {
    const lines = (session.patches?.[i] ?? '').split('\n').slice(2)
    return { path: f.path, added: lines.filter(l => l.startsWith('+')).length,
      removed: lines.filter(l => l.startsWith('-')).length }
  })
  let status = 'ok'
  if (files.some(f => f.state === 'drift')) status = 'drift'
  if (session.intent) status = 'pending'
  if (files.some(f => f.state === 'unavailable')) status = 'unavailable'
  return { status, report: { session: session.id, phase: session.phase, files, proposedDiff: patches,
    lastUserTest: test ? { path: test.path, stage: test.stage ?? 'applied', started: test.started, status: test.status,
      matchesCurrentInputs: digest !== null && test.digest === digest } : null,
    lastScheduledTest: latest ? { path: latest.test_path, started: new Date(latest.started).toISOString(),
      status: latest.status, matchesAuthorizedInputs: digest !== null && latest.snapshot === digest } : null } }
}

function incidentOutcome(status, report) {
  if (status === 'schedule-error') return {cause:report.cause,signature:report.cause}
  if (status === 'unavailable') {
    const paths = (report.files ?? []).filter(f => f.state === 'unavailable').map(f => f.path).sort()
    const cause = paths.length ? 'review-input-unavailable' : 'review-session-unavailable'
    return {cause,signature:hash(JSON.stringify([cause,paths]))}
  }
  if (status === 'error') return {cause:'test-runner-error',signature:'test-runner-error'}
  if (status === 'failed') {
    const cause = report.signal ? 'test-interrupted' : report.assertionFailure ? 'assertion-failed' : 'test-failed'
    return {cause,signature:report.failureSignature || cause}
  }
}

// Called only after a single running -> final transition inside the slot's
// transaction. An uncertain/blocked execution provides no evidence of recovery.
function observeOutcome(store, jobId, slot, now, status, report) {
  const failure = incidentOutcome(status,report)
  if (!failure && !['ok','passed','drift','pending'].includes(status)) return
  const open = store.db.prepare('SELECT * FROM automation_incidents WHERE job_id=? AND closed_at IS NULL').get(jobId)
  if (open && failure?.signature === open.signature && failure.cause === open.cause) {
    store.db.prepare('UPDATE automation_incidents SET occurrences=occurrences+1,last_at=?,last_slot=? WHERE id=?')
      .run(now,slot,open.id)
    return open.occurrences + 1
  }
  if (open) {
    store.db.prepare('UPDATE automation_incidents SET closed_at=?,closure=? WHERE id=?')
      .run(now,failure ? 'cause-changed' : 'recovered',open.id)
  }
  if (!failure) return
  store.db.prepare('INSERT INTO automation_incidents (job_id,cause,signature,first_at,last_at,occurrences,first_slot,last_slot) VALUES (?,?,?,?,?,1,?,?)')
    .run(jobId,failure.cause,failure.signature,now,now,slot,slot)
  return 1
}

function finish(store, job, slot, status, report) {
  const now = Date.now()
  const saved = store.db.prepare("UPDATE automation_runs SET status=?,report=?,finished=? WHERE job_id=? AND slot=? AND status='running'")
    .run(status,JSON.stringify(report),now,job.id,slot)
  if (!saved.changes) return
  store.db.prepare("UPDATE automation_jobs SET active_slot=NULL,active_until=NULL," +
    " state=CASE WHEN state='running' THEN 'completed' ELSE state END WHERE id=? AND active_slot=?")
    .run(job.id,slot)
  return observeOutcome(store,job.id,slot,now,status,report)
}

// A reservation and its schedule advancement commit together. A killed test can
// leave unknown execution status. The same slot is never launched a second time.
function expireInterrupted(store, cutoff) {
  const expired = store.db.prepare('SELECT id,active_slot FROM automation_jobs WHERE active_until<=?').all(cutoff)
  if (!expired.length) return
  store.transaction(() => {
    for (const { id,active_slot } of expired) {
      const job = store.db.prepare('SELECT * FROM automation_jobs WHERE id=? AND active_slot=? AND active_until<=?').get(id,active_slot,cutoff)
      if (job) finish(store,job,active_slot,'unknown',{ message: 'Worker did not record completion. The reserved test slot will not replay.' })
    }
  })
}

const jobsWithCalendar = 'SELECT j.*,d.wall_time,d.zone FROM automation_jobs j LEFT JOIN automation_daily d ON d.job_id=j.id '

const scheduleError = cause => Object.assign(Error(cause),{scheduleCause:cause})

function advance(job, cutoff) {
  if (!Number.isSafeInteger(job.next_at) || !Number.isFinite(new Date(job.next_at).getTime())) throw scheduleError('calendar-date-invalid')
  if (job.wall_time !== null) {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(job.wall_time)) throw scheduleError('calendar-time-invalid')
    if (typeof job.zone !== 'string' || !job.zone.length) throw scheduleError('calendar-zone-invalid')
    let runDay
    try { runDay = localDate(cutoff,job.zone) } catch { throw scheduleError('calendar-zone-invalid') }
    const slotDay = localDate(job.next_at,job.zone)
    const days = slotDay.until(runDay,{largestUnit:'days'}).days
    const todayDue = dailyInstant(runDay,job.wall_time,job.zone) <= cutoff
    // A catch-up before today's wall time consumes today, preventing a second firing that day.
    return { next: dailyInstant(runDay.add({days:1}),job.wall_time,job.zone), skipped: Math.max(0,days-(todayDue ? 0 : 1)) }
  }
  if (job.interval_ms === null) return { next: null, skipped: 0 }
  if (!Number.isSafeInteger(job.interval_ms) || job.interval_ms <= 0) throw scheduleError('calendar-interval-invalid')
  const skipped = Math.floor((cutoff-job.next_at)/job.interval_ms)
  const next = job.next_at+(skipped+1)*job.interval_ms
  if (!Number.isSafeInteger(next) || !Number.isFinite(new Date(next).getTime())) throw scheduleError('calendar-date-invalid')
  return {next,skipped}
}

function reserve(store, cutoff, ownsWorker) {
  const due = jobsWithCalendar + "WHERE j.state='scheduled' AND j.active_slot IS NULL AND j.next_at<=? ORDER BY j.next_at,j.id LIMIT 1"
  if (!store.db.prepare(due).get(cutoff)) return
  return store.transaction(() => {
    if (ownsWorker && !ownsWorker()) return
    const job = store.db.prepare(due).get(cutoff)
    if (!job) return
    const slot = job.next_at
    let schedule
    try {
      schedule = advance(job,job.wall_time !== null ? Math.max(cutoff,Date.now()) : cutoff)
    } catch (error) {
      // Keep database/transaction errors outside this catch. Only calculation
      // failures can consume a slot without running its payload.
      const cause = error.scheduleCause ?? 'calendar-calculation-error'
      store.db.prepare("INSERT INTO automation_runs(job_id,slot,started,status,report) VALUES (?,?,?,'running','{}')")
        .run(job.id,slot,Date.now())
      const count = finish(store,job,slot,'schedule-error',{cause,executed:false})
      const paused = count >= 3
      store.db.prepare('UPDATE automation_jobs SET next_at=?,state=? WHERE id=?')
        .run(paused ? null : Math.max(cutoff,Date.now())+60000,paused ? 'paused' : 'scheduled',job.id)
      return {job,slot,reviewStatus:paused ? 'schedule-error (paused)' : 'schedule-error'}
    }
    const { skipped,next } = schedule
    store.db.prepare('INSERT INTO automation_runs (job_id,slot,started,status,report) VALUES (?,?,?,?,?)')
      .run(job.id,slot,Date.now(),'running','{}')
    store.db.prepare('UPDATE automation_jobs SET next_at=?, state=?,active_slot=?,active_until=? WHERE id=?')
      .run(next,next === null ? 'running' : 'scheduled',slot,Date.now()+120000,job.id)
    if (job.test_path !== null) return { job,slot,skipped }
    let result
    try { result = review(store,job,store.get(job.session_id)) }
    catch (e) { result = { status: 'unavailable', report: { message: e.message } } }
    // Pure reads, the review history and next deadline are one transaction.
    finish(store,job,slot,result.status,{ missedIntervals: skipped, ...result.report })
    return { job,slot,reviewStatus: result.status }
  })
}

function runReservedTest(store, item) {
  const { job,slot,skipped } = item
  let snapshot
  let status = 'skipped'
  let report = { missedIntervals: skipped, test: job.test_path }
  try {
    const s = store.get(job.session_id)
    verifyIdentity(job,s)
    snapshot = captureTestSnapshot(s,job.test_path)
    if (snapshot.digest !== job.snapshot) throw Error('Selected files changed since test authorization')
    requireProjectAction(store, s.repo, 'test.run')
    status = 'error'
    // The runner receives the exact bytes whose digest was just checked.
    const result = executeTestSnapshot(snapshot.files,job.test_path)
    status = result.verification === 'incomplete' ? 'inconclusive' : result.status === 0 ? 'passed' : 'failed'
    Object.assign(report, { exit: result.status, signal: result.signal, digest: snapshot.digest,
      output: result.output.slice(-6000) })
    if (status === 'failed') {
      const details = result.output.split(/\r?\n/).map(s => s.trim())
        .filter(s => /^(?:not ok \d+ - |(?:code|operator): )/.test(s)).slice(0,32)
        .map(s => s.replace(/^not ok \d+ - /,'').slice(0,240))
      report.assertionFailure = details.some(s => /^code: ['"]?ERR_ASSERTION\b/.test(s))
      report.failureSignature = hash(JSON.stringify([result.status,result.signal,details]))
    }
  } catch (e) { report.message = e.message }
  store.transaction(() => finish(store,job,slot,status,report))
  return status
}

export function runDue(store, ownsWorker) {
  const cutoff = Date.now()
  expireInterrupted(store,cutoff)
  const result = []
  for (let i=0; i<100; i++) {
    const item = reserve(store,cutoff,ownsWorker)
    if (!item) break
    const status = item.reviewStatus ?? runReservedTest(store,item)
    result.push('Job ' + item.job.id + ' due ' + displayTime(item.slot) + ' | ' + status)
  }
  return result
}

async function worker(store) {
  const stop = new AbortController()
  const shutdown = () => stop.abort()
  process.once('SIGINT',shutdown)
  process.once('SIGTERM',shutdown)
  try {
    console.log('Automation worker ready. Ctrl+C stops it.')
    while (!stop.signal.aborted) {
      const lines = runDue(store)
      if (lines.length) console.log(present(lines.join('\n')))
      try { await delay(lines.length === 100 ? 0 : 1000,undefined,{signal:stop.signal}) }
      catch (e) { if (e.name !== 'AbortError') throw e }
    }
    return 'Automation worker stopped.'
  } finally {
    process.removeListener('SIGINT',shutdown)
    process.removeListener('SIGTERM',shutdown)
  }
}

const specs = {
  add: { count: [1], options: { at: 'string', every: 'string', daily: 'string', tz: 'string', test: 'string', 'allow-test': 'boolean' } },
  list: { count: [0] }, history: { count: [0,1], options: { limit: 'string' } }, cancel: { count: [1] },
  incidents: { count:[0,1], options:{limit:'string',json:'boolean'} },
  reactivate: {count:[1], options:{daily:'string',tz:'string',every:'string'}},
  'run-due': { count: [0] }, worker: { count: [0] },
  start: { count: [0] }, status: { count: [0] }, stop: { count: [0] }
}

export async function automationCommand(store, args) {
  const [verb = '--help', ...rest] = args
  if (verb === '--help' && !rest.length) return help
  if (!Object.hasOwn(specs,verb)) throw Error('Unknown automation command. Run issuework automation --help.')
  const spec = specs[verb]
  const options = Object.fromEntries(Object.entries(spec.options ?? {}).map(([key,type]) => [key,{type}]))
  const {positionals,values,tokens} = parseArgs({args:rest,options,allowPositionals:true,strict:true,tokens:true})
  const names = tokens.filter(t => t.kind === 'option').map(t => t.name)
  if (!spec.count.includes(positionals.length) || new Set(names).size !== names.length) throw Error('Invalid or duplicate automation arguments')
  init(store)
  const id = positionals[0]
  if (verb === 'start' || verb === 'status' || verb === 'stop') {
    const { backgroundCommand } = await import('./background.mjs')
    return present(await backgroundCommand(store,verb))
  }
  if (verb === 'add') return present(createJob(store,id,values))
  if (verb === 'reactivate') return present(reactivate(store,id,values))
  if (verb === 'worker') return worker(store)
  if (verb === 'run-due') return present(runDue(store).join('\n') || 'No due jobs.')
  if (verb === 'list') {
    const jobs = store.db.prepare(jobsWithCalendar + 'ORDER BY j.rowid DESC').all()
    return present(jobs.map(j => [j.id,j.state,j.test_path === null ? 'review' : 'test '+j.test_path,
      'session '+j.session_id, j.wall_time ? 'daily '+j.wall_time+' '+j.zone : j.interval_ms ? 'every '+j.interval_ms+' ms' : 'once',
      j.next_at === null ? 'no next run' : 'due '+displayTime(j.next_at)].join(' | ')).join('\n') || 'No automation jobs.')
  }
  if (id && !store.db.prepare('SELECT 1 FROM automation_jobs WHERE id=?').get(id)) throw Error('Unknown automation job')
  if (verb === 'cancel') {
    const result = store.db.prepare("UPDATE automation_jobs SET state='cancelled',next_at=NULL WHERE id=? AND state IN ('scheduled','paused')").run(id)
    return result.changes ? 'Cancelled '+id+'. Already reserved runs may finish.' : 'Job has no future runs.'
  }
  const limit = values.limit === undefined ? 50 : Number(values.limit)
  if (!Number.isInteger(limit) || limit<1 || limit>500) throw Error('Choose a history limit from 1 to 500')
  const filter = id ? 'WHERE job_id=?' : ''
  if (verb === 'incidents') {
    const rows = store.db.prepare('SELECT * FROM automation_incidents '+filter+' ORDER BY id DESC LIMIT ?').all(...(id ? [id,limit] : [limit]))
    const incidents = rows.map(r => ({id:r.id,jobId:r.job_id,cause:r.cause,signature:r.signature,
      firstAt:displayTime(r.first_at),lastAt:displayTime(r.last_at),occurrences:r.occurrences,
      firstSlot:displayTime(r.first_slot),lastSlot:displayTime(r.last_slot),
      closedAt:r.closed_at === null ? null : displayTime(r.closed_at),resolution:r.closure}))
    if (values.json) return JSON.stringify(incidents,null,2)
    return present(incidents.map(i => i.jobId+' | '+i.cause+' | '+i.occurrences+' occurrence(s) | first '+i.firstAt+' | last '+i.lastAt+
      (i.closedAt ? ' | '+i.resolution+' '+i.closedAt : ' | open')).join('\n') || 'No incidents recorded.')
  }
  const runs = store.db.prepare('SELECT * FROM automation_runs '+filter+' ORDER BY rowid DESC LIMIT ?').all(...(id ? [id,limit] : [limit]))
  return present(runs.map(r => r.job_id+' | due '+displayTime(r.slot)+' | '+r.status+'\n'+
    JSON.stringify(JSON.parse(r.report),null,2)).join('\n') || 'No runs recorded.')
}

