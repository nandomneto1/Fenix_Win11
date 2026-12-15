import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { runDue } from './automation.mjs'
import { stateDir, Store } from './store.mjs'

// The test runner can block for 30 seconds. Leave room for it to return
// before treating an unresponsive worker as stale.
const staleAfter = 90000
const startupTimeout = 15000

function schema(store) {
  store.db.exec("CREATE TABLE IF NOT EXISTS automation_worker (singleton INTEGER PRIMARY KEY CHECK(singleton=1)," +
    "generation TEXT NOT NULL,state TEXT NOT NULL,pid INTEGER,started INTEGER NOT NULL,heartbeat INTEGER NOT NULL,detail TEXT);" +
    "CREATE TABLE IF NOT EXISTS automation_worker_events (seq INTEGER PRIMARY KEY,generation TEXT NOT NULL,time INTEGER NOT NULL,event TEXT NOT NULL)")
}
const current = store => store.db.prepare('SELECT * FROM automation_worker WHERE singleton=1').get()

function log(store, generation, event) {
  store.db.prepare('INSERT INTO automation_worker_events(generation,time,event) VALUES(?,?,?)').run(generation,Date.now(),event)
}

function stale(row) {
  if (!row || !['starting','running','stopping'].includes(row.state)) return false
  const age = Date.now()-row.heartbeat
  return age > (row.state==='starting' ? startupTimeout : staleAfter)
}

function describe(row) {
  if (!row) return 'Background scheduler: stopped'
  const lines = ['Background scheduler: '+(stale(row) ? 'stale' : row.state)]
  if (row.pid !== null) lines.push('PID '+row.pid+(row.state==='stopped' || row.state==='failed' ? ' (last worker)' : ''))
  lines.push('Heartbeat '+new Date(row.heartbeat).toISOString())
  if (row.detail) lines.push(row.detail)
  if (stale(row)) lines.push('Run issuework automation start to replace this stale worker.')
  return lines.join('\n')
}

function shutdown(store, generation, state, detail) {
  const updated = store.db.prepare('UPDATE automation_worker SET state=?,heartbeat=?,detail=? WHERE singleton=1 AND generation=?')
    .run(state,Date.now(),detail,generation)
  if (updated.changes) log(store,generation,state+(detail ? ' | '+detail : ''))
}

function childEnvironment(directory) {
  // The worker is independent of the caller's cwd, shell, account and Node preload settings.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|HOME|USERPROFILE|LANG|LC_ALL|TEMP|TMP|TMPDIR)$/i.test(key)))
  env.ISSUEWORK_HOME = directory
  return env
}

async function start(store) {
  const generation = randomUUID()
  const reservation = store.transaction(() => {
    const old = current(store)
    if (old && ['starting','running','stopping'].includes(old.state) && !stale(old)) {
      return {generation:old.generation,state:old.state}
    }
    if (stale(old)) log(store,old.generation,'stale worker superseded')
    const now = Date.now()
    store.db.prepare('INSERT OR REPLACE INTO automation_worker VALUES(1,?,?,?,?,?,?)')
      .run(generation,'starting',null,now,now,null)
    log(store,generation,'start requested')
    return {generation,state:'starting'}
  })
  if (reservation.state==='running') return describe(current(store))+'\nAlready running.'
  if (reservation.state==='stopping') return describe(current(store))+'\nWait for the current test to finish before starting again.'

  let childExit
  if (reservation.generation===generation) {
    try {
      const dir = stateDir()
      const child = spawn(process.execPath,[fileURLToPath(import.meta.url),'--serve',generation],{
        detached:true,windowsHide:true,stdio:'ignore',cwd:dir,env:childEnvironment(dir),shell:false
      })
      child.once('exit',(code,signal) => { childExit = 'Child exited '+(signal ?? code) })
      await once(child,'spawn')
      child.unref()
    } catch (e) {
      store.transaction(() => {
        const row=current(store)
        if (row?.generation===generation && row.state==='starting') shutdown(store,generation,'failed',e.message)
      })
      throw e
    }
  }

  // Use elapsed time within this process. Wall time can jump during clock
  // synchronization and is only needed for records shared across processes.
  const until = performance.now()+startupTimeout
  while (performance.now()<until) {
    const row = current(store)
    if (row?.generation!==reservation.generation) throw Error('Worker start was superseded')
    if (row.state==='running') return describe(row)
    if (row.state!=='starting') throw Error('Worker startup ended: '+describe(row))
    if (childExit) break
    await delay(75)
  }
  // A parallel caller observing a startup has no authority to cancel the launcher.
  if (reservation.generation===generation) store.transaction(() => {
    const row = current(store)
    if (row?.generation===generation && row.state==='starting') {
      shutdown(store,generation,'failed',childExit ?? 'Startup handshake timed out.')
    }
  })
  const last = current(store)
  if (last?.generation===reservation.generation && last.state==='running') return describe(last)
  throw Error('Worker did not confirm startup: '+describe(last))
}

async function stop(store) {
  const generation = store.transaction(() => {
    const row = current(store)
    if (!row || row.state==='stopped' || row.state==='failed') return
    if (row.state==='starting' || stale(row)) {
      shutdown(store,row.generation,'stopped','Worker reservation revoked.')
      return
    }
    if (row.state==='running') {
      store.db.prepare("UPDATE automation_worker SET state='stopping' WHERE singleton=1 AND generation=?").run(row.generation)
      log(store,row.generation,'stop requested')
    }
    return row.generation
  })
  if (!generation) return describe(current(store))
  const until = performance.now()+4000
  while (performance.now()<until) {
    const row = current(store)
    if (row?.generation!==generation) return 'Previous background scheduler stopped. Another start was requested.'
    if (row.state!=='stopping') return describe(row)
    await delay(75)
  }
  return describe(current(store))+'\nStop requested. An already reserved job may finish. Check automation status.'
}

export async function backgroundCommand(store,verb) {
  schema(store)
  if (verb==='start') return start(store)
  if (verb==='stop') return stop(store)
  return describe(current(store))
}

async function serve(generation) {
  if (!/^[a-f0-9-]{36}$/.test(generation ?? '')) throw Error('Invalid worker generation')
  const store = new Store()
  const stopSignal = new AbortController()
  const abort = () => stopSignal.abort()
  process.once('SIGTERM',abort)
  process.once('SIGINT',abort)
  try {
    schema(store)
    const attached = store.transaction(() => {
      const change = store.db.prepare("UPDATE automation_worker SET state='running',pid=?,heartbeat=? " +
        "WHERE singleton=1 AND generation=? AND state='starting'").run(process.pid,Date.now(),generation)
      if (change.changes) log(store,generation,'running')
      return change.changes
    })
    if (!attached) return
    // reserve() calls this inside BEGIN IMMEDIATE, fencing a superseded worker
    // even if stop/start arrives between its idle poll and its next reservation.
    const active = store.db.prepare("SELECT 1 FROM automation_worker WHERE singleton=1 AND generation=? AND state='running'")
    const heartbeat = store.db.prepare("UPDATE automation_worker SET heartbeat=? WHERE singleton=1 AND generation=? AND state='running'")
    let lastBeat = performance.now()
    const ownsWorker = () => {
      if (stopSignal.signal.aborted) return false
      const now=performance.now()
      if (now-lastBeat<3000) return !!active.get(generation)
      // Extend before each reservation: a long queue can contain many 30s tests.
      const renewed=heartbeat.run(Date.now(),generation).changes
      if (renewed) lastBeat=now
      return !!renewed
    }
    while (!stopSignal.signal.aborted) {
      try {
        if (!ownsWorker()) break
        const runs = runDue(store,ownsWorker)
        await delay(runs.length===100 ? 0 : 500,undefined,{signal:stopSignal.signal})
      } catch (e) {
        if (e.name==='AbortError' && stopSignal.signal.aborted) break
        if (![5,6].includes((e.errcode ?? 0) & 255)) throw e
        await delay(200)
      }
    }
    store.transaction(() => shutdown(store,generation,'stopped',null))
  } catch (e) {
    store.transaction(() => shutdown(store,generation,'failed',e.message))
    throw e
  } finally {
    process.removeListener('SIGTERM',abort)
    process.removeListener('SIGINT',abort)
    store.close()
  }
}

if (import.meta.main) {
  if (process.argv.length!==4 || process.argv[2]!=='--serve') throw Error('Use issuework automation start')
  await serve(process.argv[3])
}

