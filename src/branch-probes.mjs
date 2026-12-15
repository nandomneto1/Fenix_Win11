import {executeTestSnapshot} from './core.mjs'
import {predicateLine} from './repair-review.mjs'
import {testEvidence} from './test-evidence.mjs'

// Test an isolated reversal to locate an observable decision. A probe never
// becomes a proposed edit. Only the model can author the eventual condition.
export function locateBranch(files, protectedPaths, named, source, before) {
  if (!before.complete) return
  const editable = files.filter(f=>f.path !== named && !protectedPaths.includes(f.path))
  if (editable.length !== 1) return
  const file = editable[0]
  if (!/\.[cm]?js$/.test(file.path) || Buffer.byteLength(file.text)>4096 || /\r(?!\n)/.test(file.text)) return
  const rows = file.text.split(/\r?\n/)
  if (rows.length > 100) return
  const eol = file.text.includes('\r\n') ? '\r\n' : '\n'
  if (rows.join(eol) !== file.text) return
  const snapshot = files.some(f=>f.path===named) ? files : [...files,{path:named,text:source}]
  if (snapshot.find(f=>f.path===named).text !== source) return
  let found, probes = 0
  const deadline = performance.now()+4500
  for (const [i,line] of rows.entries()) {
    const p = predicateLine(line)
    if (!p) continue
    const budget = Math.min(1200,Math.floor(deadline-performance.now()))
    if (++probes > 6 || budget < 100) return
    const variant = rows.slice()
    variant[i] = p.start+'!('+p.expression+')'+p.end
    const temporary = snapshot.map(f=>f===file ? {...file,text:variant.join(eol)} : f)
    const run = executeTestSnapshot(temporary,named,budget)
    if (run.status !== 0) continue
    const after = testEvidence(run.output)
    if (!after.complete || after.cases.length !== before.cases.length ||
        after.cases.some((c,j)=>c.key !== before.cases[j].key || c.type !== before.cases[j].type || c.ignored !== before.cases[j].ignored)) continue
    const failures = before.cases.filter(c=>c.type==='test' && !c.ignored && !c.passed)
    if (!failures.length || failures.length > 8 || failures.some(c=>c.name.length > 180 ||
        c.name.includes(named) || /[/\\]|\.[cm]?js\b|[\p{Cc}\p{Cf}]/iu.test(c.name))) continue
    if (found) return // Several lines explained the same observations.
    found = {path:file.path,line:i+1,changedOutcomes:failures.map(c=>({name:c.name,from:'fail',to:'pass'}))}
  }
  return found
}
