import fs from 'node:fs'
import {executeTestSnapshot} from './core.mjs'
import {hash, MAX_FILE} from './files.mjs'
import {testEvidence} from './test-evidence.mjs'

// The reviewer owns the two suites and their named case population. Each runs in
// a fresh Node permission sandbox with access only to its own test and subject.
export function readPromotionChecks(filename) {
  if (!filename) throw Error('Independent patch and wording tests are required. Supply --checks <review.json>.')
  if (fs.statSync(filename).size > MAX_FILE) throw Error('Promotion checks exceed the size limit')
  return JSON.parse(fs.readFileSync(filename,'utf8').replace(/^\uFEFF/,''))
}

function grade(subject, filename, suite, cases) {
  const testPath='review.test.cjs'
  const run=executeTestSnapshot([{path:filename,text:subject},{path:testPath,text:suite}],testPath)
  const evidence=testEvidence(run.output)
  const observations=evidence.cases.filter(c=>c.type==='test')
  const byName=new Map(observations.map(c=>[c.name,c]))
  const complete=evidence.complete && !run.signal && observations.length===cases.length &&
    byName.size===cases.length && cases.every(name=>byName.has(name) && !byName.get(name).ignored)
  const failed=cases.filter(name=>!byName.get(name)?.passed || byName.get(name).ignored)
  return {subjectSha256:hash(subject),suiteSha256:hash(suite),passed:cases.length-failed.length,total:cases.length,
    complete,exit:run.status,failed,approved:complete && run.status===0 && failed.length===0}
}

export function evaluateLessonPromotion(patch,guidance,checks) {
  if (checks?.format!==1 || !['cjs','mjs','js'].includes(checks.extension) ||
      !Array.isArray(checks.cases) || !checks.cases.length || checks.cases.length>256 ||
      checks.cases.some(s=>typeof s!=='string' || !s.trim() || s.length>180) ||
      new Set(checks.cases).size!==checks.cases.length ||
      ![checks.patchTest,checks.wordingTest].every(s=>typeof s==='string' && s.trim() && Buffer.byteLength(s)<=MAX_FILE) ||
      checks.patchTest===checks.wordingTest) throw Error('Independent patch and wording tests with named cases are required')
  const patchGrade=grade(patch,'candidate.'+checks.extension,checks.patchTest,checks.cases)
  const wordingGrade=grade(guidance,'lesson.txt',checks.wordingTest,checks.cases)
  return {format:1,populationSha256:hash(JSON.stringify(checks.cases)),patch:patchGrade,wording:wordingGrade,
    eligible:patchGrade.approved && wordingGrade.approved}
}

export function requireLessonPromotion(patch,guidance,checks) {
  const result=evaluateLessonPromotion(patch,guidance,checks)
  if (!result.eligible) {
    const describe=grade=>grade.passed+'/'+grade.total+(grade.complete?'':' (incomplete)')+
      (grade.failed.length?' ['+grade.failed.slice(0,3).join(', ')+']':'')
    const err=Error('Promotion blocked. Patch '+describe(result.patch)+'. Wording '+describe(result.wording)+'.')
    err.assessment=result
    throw err
  }
  return result
}
