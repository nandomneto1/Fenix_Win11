import { confirmedCandidateLessons, lessonAttemptsFor } from './lesson-attempts.mjs'
import { modelCallBudget } from './model-budget.mjs'
import { inconclusiveCheck } from './test-evidence.mjs'

// Build the view from one SQLite read snapshot. A reviewer can open any
// member of the chain, even after the disposable checkout has been removed.
function lineage(store, id) {
  let root = store.get(id)
  function neighbor(node, link, inverse, seen) {
    const other = store.get(node[link])
    if (seen.has(other.id) || other[inverse] !== node.id ||
        other.repo !== node.repo || other.directoryId !== node.directoryId) {
      throw Error('Inconsistent revision lineage in local session history')
    }
    seen.add(other.id)
    return other
  }
  const ancestors = new Set([root.id])
  while (root.revisionOf) root = neighbor(root,'revisionOf','revisionChild',ancestors)
  const nodes = [root], seen = new Set([root.id])
  while (nodes.at(-1).revisionChild) nodes.push(neighbor(nodes.at(-1),'revisionChild','revisionOf',seen))
  return nodes
}

function tokens(usage) {
  const {inputTokens,outputTokens} = usage || {}
  if (![inputTokens,outputTokens].every(n=>Number.isSafeInteger(n) && n>=0)) return null
  return {input:inputTokens,output:outputTokens}
}

function declinedAttempt(entry) {
  if (!entry.event?.startsWith('Declined revision: ')) return
  const known = entry.revisionAttempt
  if (known) {
    const codes = ['incomplete','format','scope','syntax','search','invalid']
    return {round:known.round,reason:codes.includes(known.code) ? known.code : 'unclassified',tokens:tokens(known.usage),
      ...(known.usage?.lessonFallback ? {lessonFallback:true} : {})}
  }
  // Older sessions stored counters at the end of a human-readable message.
  // Never expose the message, which can contain a provider diagnostic.
  const marker = ' | usage ', at = entry.event.lastIndexOf(marker)
  let usage
  if (at>=0) {
    try { usage=JSON.parse(entry.event.slice(at+marker.length)) } catch { /* optional older metadata */ }
  }
  return {round:null,reason:'unclassified',tokens:tokens(usage)}
}

function summarize(node,store) {
  const checks = {}
  for (const run of node.tests) {
    const stage = ['candidate','revision-comparison','revision-base'].includes(run.stage) ? run.stage : 'working'
    const counts = checks[stage] ??= {passed:0,failed:0,unfinished:0}
    if (Number.isInteger(run.status) && !inconclusiveCheck(run)) counts[run.status === 0 ? 'passed' : 'failed']++
    else counts.unfinished++
  }
  const declined = node.history.map(declinedAttempt).filter(Boolean)
  const budgetStops = node.history.filter(e=>e.modelBudgetStop).map(({modelBudgetStop:stop})=>({
    round:stop.round,diagnosisTokens:tokens(stop.diagnosisUsage)
  }))
  const feedback = node.revisionFeedback
  const confirmed=confirmedCandidateLessons(store,node)
  const oldDecline=node.history.some(h=>/^Declined (revision|provider proposal): /.test(h.event) && !h.lessonAttemptId)
  const legacy=oldDecline || Boolean(node.receipt && node.revisionRound!==0 && confirmed===null)
  return {id:node.id,phase:node.phase,round:node.revisionRound ?? null,blocked:node.revisionBlocked === true,
    superseded:Boolean(node.revisionChild),lessonsUsed:confirmed ?? node.lessonIds?.length ?? 0,
    lessonAttempts:lessonAttemptsFor(store,node),budgetStops,...(legacy ? {earlierLessonVersionsUnknown:true} : {}),
    ...(node.usage?.lessonFallback ? {lessonFallback:true} : {}),
    base:feedback?.reusedCandidateSession ?? (feedback?.restartFromCaptured ? 'captured' : node.revisionOf ?? null),
    retainedBase:feedback?.retainedBase?.session ?? null,
    tokens:node.revisionRound>0 ? tokens(node.usage) : null,declined,checks}
}

export function traceRevision(store,id) {
  store.db.exec('BEGIN')
  try {
    const nodes = lineage(store,id).map(n=>summarize(n,store))
    const totals = {editAttempts:0,withTokenCounts:0,inputTokens:0,outputTokens:0}
    for (const n of nodes) {
      const usages = n.declined.map(a=>a.tokens)
      if (n.round>0) usages.push(n.tokens)
      totals.editAttempts += usages.length
      for (const u of usages) {
        if (!u) continue
        totals.withTokenCounts++
        totals.inputTokens+=u.input
        totals.outputTokens+=u.output
      }
    }
    const modelCalls=modelCallBudget(store,nodes[0].id)
    store.db.exec('COMMIT')
    return {root:nodes[0].id,latest:nodes.at(-1).id,sessions:nodes,revisionUsage:totals,modelCalls}
  } catch (error) {
    store.db.exec('ROLLBACK')
    throw error
  }
}

export function formatTrace(trace) {
  const lines = trace.sessions.map(n=>{
    const details = [n.round === null ? 'Original session' : 'Revision '+n.round,n.id,n.phase]
    if (n.blocked) details.push('blocked')
    if (n.superseded) details.push('superseded')
    if (n.base) details.push('from '+n.base)
    if (n.retainedBase) details.push('better checked base '+n.retainedBase)
    if (n.lessonsUsed) details.push('lessons '+n.lessonsUsed)
    if (n.lessonFallback) details.push('retried without project guidance')
    const row = [details.join(' | ')]
    for (const stop of n.budgetStops || []) {
      const u=stop.diagnosisTokens
      row.push('  Model-call limit reached in round '+stop.round+
        (u ? ' after diagnosis | '+u.input+' input / '+u.output+' output tokens' : ''))
    }
    if (n.lessonAttempts===null || n.earlierLessonVersionsUnknown) row.push('  Earlier lesson versions unavailable for this history')
    for (const a of n.lessonAttempts || []) {
      row.push('  '+a.stage+' attempt '+a.round+' '+a.id+' | '+a.outcome+' | '+a.delivery+' | '+a.verification+
        (a.fallback ? ' | retried without project guidance' : ''))
      for (const l of a.lessons) row.push('    Lesson '+l.id+' v'+l.version+' | SHA-256 '+l.sha256+(l.firstUse ? ' | first use' : ''))
      for (const l of a.selectedLessons ?? []) row.push('    Selected lesson '+l.id+' v'+l.version+' | SHA-256 '+l.sha256)
    }
    for (const a of n.declined) row.push('  Declined edit'+(a.round ? ' '+a.round : '')+' | '+a.reason+
      (a.lessonFallback ? ' | retried without project guidance' : ''))
    for (const [stage,c] of Object.entries(n.checks)) {
      row.push('  '+stage+' checks | '+c.passed+' passed, '+c.failed+' failed, '+c.unfinished+' unfinished')
    }
    return row.join('\n')
  })
  const t = trace.revisionUsage
  if (trace.modelCalls) {
    const {used,limit,remaining}=trace.modelCalls
    lines.push('Revision model calls reserved '+used+(limit===null ? ' (unlimited)' : ' / '+limit+' | remaining '+remaining))
  }
  lines.push('Recorded revision edit attempts '+t.editAttempts+' | recorded tokens '+t.inputTokens+' in / '+t.outputTokens+
    ' out ('+t.withTokenCounts+'/'+t.editAttempts+' attempts with counters)')
  lines.push('Latest session '+trace.latest)
  return lines.join('\n')
}
