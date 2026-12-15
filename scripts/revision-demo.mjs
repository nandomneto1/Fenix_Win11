import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'
import {parseArgs} from 'node:util'

const {values} = parseArgs({options:{ollama:{type:'string'}}})
const cli = fileURLToPath(new URL('../bin/issuework.mjs',import.meta.url))
const root = fs.mkdtempSync(path.join(os.tmpdir(),'issuework-revision-demo-'))
const repo = path.join(root,'repo')
const env = {...process.env,ISSUEWORK_HOME:path.join(root,'store')}
function run(...args) {
  const result = spawnSync(process.execPath,[cli,...args],{cwd:root,env,encoding:'utf8',timeout:1200000,windowsHide:true})
  assert.equal(result.status,0,result.error?.message || result.stderr || result.stdout)
  return result.stdout
}
function capture(output,pattern) {
  const found = pattern.exec(output)
  assert.ok(found,output.slice(-1200))
  return found[1]
}
let started = false
try {
  run('demo',repo)
  const file = path.join(repo,'shipping.mjs'), original = fs.readFileSync(file,'utf8')
  const modelArgs = values.ollama ? ['--provider','ollama','--model',values.ollama] : []
  const initial = run('new',repo,'--issue','Free shipping must include the threshold of 50. Fix only the eligibility function.',
    '--file','shipping.mjs','--file','shipping.test.mjs','--defer-plan',...modelArgs)
  const parent = capture(initial,/^Session (\S+)$/m)
  const revised = run('revise',parent,'shipping.test.mjs','--allow-test','--max-rounds','3')
  assert.match(revised,/^Revision status passed$/m)
  const child = capture(revised,/^Session (\S+)$/m), receipt = capture(revised,/^Receipt ([a-f0-9]{64})$/m)
  assert.notEqual(parent,child)
  assert.equal(fs.readFileSync(file,'utf8'),original)
  console.log(revised.slice(0,revised.indexOf('Working file')).trim())
  const trace = JSON.parse(run('trace',parent,'--json'))
  assert.equal(trace.latest,child)
  assert.ok(trace.revisionUsage.editAttempts>0)
  console.log(run('trace',child).trim())
  run('approve',child,receipt)
  assert.match(run('lessons','list',repo),/pending revision-verified "shipping.mjs"/)
  console.log('The initial test failed and the revised test run passed. A pending lesson was created for shipping.mjs.')
  const job = capture(run('automation','add',child,'--at',new Date(Date.now()+1700).toISOString(),'--test','shipping.test.mjs','--allow-test'),/^Job (\S+)$/m)
  started = true
  assert.match(run('automation','start'),/running/)
  const end = Date.now()+20000
  let history
  do {
    await delay(350)
    history = run('automation','history',job)
  } while (!history.includes('| passed') && Date.now() < end)
  assert.match(history,/\| passed/)
  console.log('The scheduler ran the test after the initiating command exited.')
  run('automation','stop')
  assert.match(run('automation','status'),/stopped/)
  started = false
  run('undo',child,receipt)
  assert.equal(fs.readFileSync(file,'utf8'),original)
  console.log('Undo verified. The temporary scheduler stopped.')
} finally {
  if (started) run('automation','stop')
  fs.rmSync(root,{recursive:true,force:true,maxRetries:3})
}
