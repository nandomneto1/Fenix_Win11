import {AsyncLocalStorage} from 'node:async_hooks'

// The scope follows wrappers around the provider without placing budget or
// database identifiers in model input. Separate revisions have separate scopes.
const scope = new AsyncLocalStorage()
const defaultLimit = 6

export function callLimit(value) {
  if (value === undefined) return null
  if (!['number','string'].includes(typeof value) || !/^[1-9]\d*$/.test(String(value)) ||
      !Number.isSafeInteger(Number(value))) throw Error('Choose a positive safe integer for --max-model-calls')
  return Number(value)
}

function recordedCalls(usage) {
  if (usage?.simulated !== false) return 0
  return 1 + (usage.review ? 1 : 0)
}

function legacyCalls(store,root) {
  let node = store.get(root), total = 0
  const seen = new Set()
  for (;;) {
    if (seen.has(node.id)) throw Error('Cycle in the prior revision history')
    seen.add(node.id)
    if (node.revisionOf && node.revisionRound > 0) total += recordedCalls(node.usage)
    for (const entry of node.history) {
      if (!entry.event.startsWith('Declined revision: ')) continue
      let usage = entry.revisionAttempt?.usage
      if (!usage) {
        const marker=' | usage ', index=entry.event.lastIndexOf(marker)
        if (index >= 0) {
          try { usage=JSON.parse(entry.event.slice(index+marker.length)) } catch { /* Older unmetered attempt. */ }
        }
      }
      total += recordedCalls(usage)
    }
    if (!node.revisionChild) return total
    const next = store.get(node.revisionChild)
    if (next.revisionOf !== node.id || next.repo !== node.repo || next.directoryId !== node.directoryId) throw Error('Inconsistent prior revision history')
    node = next
  }
}

function balance(row) {
  return {limit:row.ceiling,used:row.used,remaining:row.ceiling === null ? null : row.ceiling-row.used,legacyRecordedCalls:row.legacy}
}

// Safe for a read-only connection and a database produced by an older release.
export function modelCallBudget(store,root) {
  if (!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='revision_model_budget'").get()) return null
  const row = store.db.prepare('SELECT ceiling,used,legacy FROM revision_model_budget WHERE root=?').get(root)
  return row ? balance(row) : null
}

function resolveCeiling(requested,previous,used) {
  if (requested === null) return previous ?? Math.max(defaultLimit,used)
  if (previous !== null && requested > previous) throw Error('The lineage model-call limit cannot be increased or reset')
  if (requested < used) throw Error('The requested model-call limit is below the '+used+' calls already reserved or recorded')
  return requested
}

export function previewModelBudget(store,root,requested) {
  const current = modelCallBudget(store,root)
  const used = current?.used ?? legacyCalls(store,root)
  const limit = resolveCeiling(requested,current?.limit ?? null,used)
  return {limit,used,remaining:limit-used,legacyRecordedCalls:current?.legacyRecordedCalls ?? used}
}

// Called inside the same BEGIN IMMEDIATE transaction that pins the test guards.
// A previously unbounded row keeps its counters and acquires a persistent ceiling.
export function bindModelBudget(store,root,requested) {
  store.db.exec('CREATE TABLE IF NOT EXISTS revision_model_budget (root TEXT PRIMARY KEY, ceiling INTEGER, used INTEGER NOT NULL, legacy INTEGER NOT NULL, CHECK(used >= legacy AND legacy >= 0 AND (ceiling IS NULL OR ceiling >= used)))')
  const {limit,used,legacyRecordedCalls} = previewModelBudget(store,root,requested)
  store.db.prepare(`INSERT INTO revision_model_budget(root,ceiling,used,legacy) VALUES (?,?,?,?)
    ON CONFLICT(root) DO UPDATE SET ceiling=excluded.ceiling WHERE ceiling IS NOT excluded.ceiling`)
    .run(root,limit,used,legacyRecordedCalls)
}

export function withModelBudget(store,root,generate) {
  return scope.run({store,root},generate)
}

// A failed-lesson reflection can also be invoked for an initial plan, before
// its first authorized code revision. That reflection has its own once-only
// reservation. Charge an already bound revision budget in the same transaction.
export function reserveBoundModelCall(store,root) {
  if (modelCallBudget(store,root)?.limit != null) reserveCall(store,root)
}

// One autocommitted conditional UPDATE is the reservation. A transport error
// or an interrupted response does not refund a request that might have arrived.
export function reserveRevisionChat() {
  const active = scope.getStore()
  if (active) reserveCall(active.store,active.root)
}

function reserveCall(store,root) {
  const row = store.db.prepare('UPDATE revision_model_budget SET used=used+1 WHERE root=? AND used < ceiling RETURNING used').get(root)
  if (!row) throw Object.assign(Error('The lineage model-call budget is exhausted'),{code:'model-budget'})
}
