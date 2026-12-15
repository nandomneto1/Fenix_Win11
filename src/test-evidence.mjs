import {present} from './files.mjs'

// Keep assertion values attached to their TAP case. Ordinary stdout, stack
// frames, file locations, multiline values and diagnostic messages stay local.
export function testEvidence(output) {
  const lines = output.split(/\r?\n/)
  const cases = []
  for (let i = 0; i < lines.length; i++) {
    const match = /^( *)(not ok|ok) (\d+) - (.+)$/.exec(lines[i])
    if (!match || lines[i+1] !== match[1]+'  ---' || !lines[i+2]?.startsWith(match[1]+'  duration_ms: ')) continue
    const [,indent,verdict,number,description] = match
    const name = description.replace(/\s+#\s*(?:SKIP|TODO)\b.*/i,'')
    const result = {key:indent+number+' '+name, name, passed:verdict === 'ok', fields:[]}
    if (name !== description) result.ignored = true
    const prefix = indent+'  '
    for (let j=i+2; j<lines.length && lines[j].startsWith(prefix); j++) {
      const field = lines[j].slice(prefix.length)
      if (field === '...') {
        if (result.type) cases.push(result)
        i = j
        break
      }
      if (field === "type: 'test'") result.type = 'test'
      if (field === "type: 'suite'") result.type = 'suite'
      const value = /^(expected|actual|operator|code): (.{1,160})$/.exec(field)
      if (value && /^(?:-?\d+(?:\.\d+)?|NaN|undefined|null|true|false|[-\w]+|'[^'\r\n]*'|"[^"\r\n]*")$/u.test(value[2])) {
        result.fields.push([value[1],value[2]])
      }
    }
  }
  const count = key => Number(new RegExp('^# '+key+' (\\d+)$','m').exec(output)?.[1] ?? NaN)
  const tests = cases.filter(c=>c.type === 'test')
  const active = tests.filter(c=>!c.ignored)
  const complete = cases.length > 0 && tests.length === count('tests') && cases.length-tests.length === count('suites') &&
    active.filter(c=>c.passed).length === count('pass') && active.filter(c=>!c.passed).length === count('fail') &&
    tests.length-active.length === count('skipped')+count('todo') && count('cancelled') === 0 && /^# duration_ms [\d.]+\s*$/m.test(output)
  return {cases,complete}
}

export function allTestsIgnored(output) {
  if (typeof output !== 'string' || !/ #\s*(?:SKIP|TODO)\b/i.test(output)) return false
  const {cases,complete} = testEvidence(output)
  if (!complete) return false
  const tests = cases.filter(c=>c.type === 'test')
  // A skipped describe() has no child test entries. An ordinary module with
  // top-level assertions has an active file test and keeps its Node verdict.
  return (tests.length ? tests : cases).every(c=>c.ignored === true)
}

// Older receipts have only the exit status and the captured TAP report.
export function inconclusiveCheck(run) {
  return run?.status === 0 && (run.verification === 'incomplete' || allTestsIgnored(run.output))
}

export function sharedEvidence(evidence, excludedPath, includePassed) {
  // A truncated/ambiguous report can include application stdout that merely
  // resembles TAP. Do not forward any of it from a test outside the selection.
  if (excludedPath && !evidence.complete) return {assertions:''}
  const permitted = text => !excludedPath || (!text.includes(excludedPath) && !/[/\\]|\.[cm]?js(?:\b|$)/i.test(text))
  const failures = []
  const passedCases = []
  let remaining = 2000
  for (const c of evidence.cases) {
    if (c.ignored || c.type === 'suite' || c.name.length > 180 || !permitted(c.name)) continue
    if (c.passed) {
      // Only the test name is observed for a successful assertion.
      if (includePassed && passedCases.length < 8) passedCases.push(present(c.name).slice(0,180))
      continue
    }
    const block = ['Failed case: '+present(c.name), ...c.fields.filter(([,v])=>permitted(v)).map(([k,v])=>k+': '+present(v))].join('\n')
    if (block.length+1 > remaining) continue
    failures.push(block)
    remaining -= block.length+1
  }
  return {assertions:failures.join('\n'), ...(passedCases.length ? {passedCases} : {})}
}

// Compare only complete runs of the same cases. A captured snapshot can
// replace the proposal if no previously passing case or complete suite regresses.
export function preservesPassingCases(candidate, captured) {
  return candidate.every((run,i) => {
    const base = captured[i]
    if (run.status === 0 && base.status !== 0) return false
    if (!run.evidence.complete || !base.evidence.complete || run.evidence.cases.length !== base.evidence.cases.length) return false
    return run.evidence.cases.every((c,n) => {
      const other = base.evidence.cases[n]
      return c.key === other.key && c.type === other.type && c.ignored === other.ignored && (!c.passed || other.passed)
    })
  })
}
