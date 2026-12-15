// This script owns the new disposable Git repository it creates and approves only its printed proposal.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'

const cli = fileURLToPath(new URL('../bin/issuework.mjs', import.meta.url))
const args = process.argv.slice(2)
if (args.length && (args.length !== 2 || args[0] !== '--ollama')) throw Error('Usage: node scripts/walkthrough.mjs [--ollama local-model]')
const [provider, model] = args.length ? ['ollama',args[1]] : ['fixture',null]
const root = fs.mkdtempSync(path.join(os.tmpdir(),'issuework-walkthrough-'))
const repo = path.join(root,'repo')
const env = { ...process.env, ISSUEWORK_HOME: path.join(root,'sessions') }
const steps = []
function run(label, argv, { expected = 0, command = process.execPath, cwd = root } = {}) {
  const t = performance.now()
  const result = spawnSync(command, argv, { cwd, env, encoding:'utf8',windowsHide:true,timeout:210000,maxBuffer:2**20 })
  const out = [result.stdout,result.stderr,result.error?.message].filter(Boolean).join('\n')
  steps.push({ step: label, ms: Math.round(performance.now()-t), exit: result.status })
  if (result.status !== expected) throw Error(label + '\n' + out)
  return result.stdout || ''
}
function heldout(expected) {
  const probe = "import {freeShipping} from './shipping.mjs'; import assert from 'node:assert/strict'; for(const n of [-20,0,49.999999,50,50.000001,80,500])assert.equal(freeShipping(n), n >= 50)"
  run(expected ? 'held-out regression red' : 'held-out regression green',
    ['--permission','--allow-fs-read=' + repo,'--input-type=module','-e',probe], {cwd:repo,expected})
}
const issue = 'Orders of exactly $50 should receive free shipping. Fix the boundary and update the customer policy.'
try {
  run('create demo',[cli,'demo',repo])
  const files = ['shipping.mjs','policy.txt','shipping.test.mjs']
  const before = files.map(f => fs.readFileSync(path.join(repo,f)))
  const fingerprints = before.map(b => createHash('sha256').update(b).digest('hex'))
  heldout(1)
  const options = model ? ['--provider',provider,'--model',model] : ['--provider',provider]
  const preview = run('propose',[cli,'new',repo,'--issue',issue,...files.flatMap(f=>['--file',f]),...options])
  console.log(preview)
  const id = /^Session ([\w-]+)$/m.exec(preview)?.[1]
  const receipt = /^Receipt ([a-f0-9]{64})$/m.exec(preview)?.[1]
  assert.ok(id && receipt)
  // Only this synthetic fixture, two intended edits, and an untouched test file may be auto-approved.
  assert.ok(preview.includes('+++ b/shipping.mjs') && preview.includes('+++ b/policy.txt') && !preview.includes('+++ b/shipping.test.mjs'))
  run('resume before approval',[cli,'resume',id])
  run('approve',[cli,'approve',id,receipt])
  const policy = fs.readFileSync(path.join(repo,'policy.txt'),'utf8')
  const tested = run('selected test',[cli,'test',id,'shipping.test.mjs','--allow-test'])
  assert.match(tested,/pass 1/)
  heldout(0)
  const reviewed = run('review',[cli,'resume',id])
  assert.match(reviewed,/exit 0/)
  const changed = run('list changed files',['diff','--name-only'],{command:'git',cwd:repo}).trim().split(/\r?\n/).sort()
  assert.deepEqual(changed,['policy.txt','shipping.mjs'])
  run('undo',[cli,'undo',id,receipt])
  files.forEach((f,i)=>assert.deepEqual(fs.readFileSync(path.join(repo,f)),before[i]))
  assert.equal(run('verify clean',['--no-optional-locks','status','--porcelain'],{command:'git',cwd:repo}).trim(),'')
  console.log(JSON.stringify({provider,model,issue,files,fingerprints,policy,changed,unintendedChanges:[],steps},null,2))
} finally {
  fs.rmSync(root,{recursive:true,force:true})
}

