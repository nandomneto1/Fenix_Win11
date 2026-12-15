import { checkCandidate } from './core.mjs'
import { lessonCommand } from './learning.mjs'

function confirmedLessons(store, session) {
  if (!session.receipt || !store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='lesson_attempts'").get()) return []
  return store.db.prepare(`SELECT DISTINCT s.lesson FROM lesson_attempts a
    JOIN lesson_attempt_selections s ON s.attempt=a.id
    WHERE a.candidate=? AND a.receipt=? AND a.provider IN ('ollama','deepseek') AND s.confirmed=1
    ORDER BY s.lesson`).all(session.id,session.receipt).map(row=>row.lesson)
}

// Keep the actual check verdict even if preparing a replacement lesson fails.
export async function checkWithLesson(store,id,path,options) {
  const allowed=options['allow-test'] === true
  if (options['revise-lesson'] && (!allowed || !options['share-failure'])) {
    throw Error('Automatic lesson revision requires --allow-test and --share-failure')
  }
  if (options['share-failure'] && !options['revise-lesson']) throw Error('For check, --share-failure requires --revise-lesson')
  const result=checkCandidate(store,id,path,allowed)
  const verification=result.verification ?? (!allowed ? 'preview' : result.status === 0 ? 'passed' : 'failed')
  const checked={...result,verification}
  if (!options['revise-lesson'] || verification !== 'failed') return checked

  const session=store.get(id)
  const ids=confirmedLessons(store,session)
  if (!ids.length) return {...checked,lessonRevision:{status:'no-confirmed-lesson'}}
  if (ids.length>1) return {...checked,lessonRevision:{status:'ambiguous',lessons:ids}}
  try {
    const model=session.provider==='deepseek'?'deepseek://'+session.model:session.model
    const draft=await lessonCommand(store,['revise-failed',session.repo,ids[0],id,path,'--model',model,'--run',result.runId,'--share-failure','--json'])
    return {...checked,lessonRevision:JSON.parse(draft)}
  } catch (error) {
    const status=error.code==='model-budget' ? 'budget-exhausted' : 'unavailable'
    return {...checked,lessonRevision:{status,reason:error.message}}
  }
}

export function formatCheck(check) {
  const draft=check.lessonRevision
  if (!draft) return check.output
  const lines=[check.output,'Lesson revision '+draft.status]
  if (draft.id) lines.push('Draft '+draft.id)
  if (draft.guidance) lines.push(draft.guidance)
  if (draft.status==='proposed') lines.push('To use this wording in future sessions: issuework lessons accept-revision <repo> '+draft.lesson+' '+draft.id+' --after-trial <verified-trial> --checks <review.json>')
  if (draft.status==='ambiguous') lines.push('Multiple lessons reached this candidate. Select one with lessons revise-failed: '+draft.lessons.join(', '))
  if (draft.reason) lines.push(draft.reason)
  return lines.join('\n')
}
