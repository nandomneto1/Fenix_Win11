// Everything created by this tour, including the job queue, lives in its temp directory.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {parseArgs} from 'node:util'

const cli = fileURLToPath(new URL('../bin/issuework.mjs',import.meta.url))
const {values}=parseArgs({options:{ollama:{type:'string'},checks:{type:'string'}}})
if (Boolean(values.ollama)!==Boolean(values.checks)) throw Error('Use tour [--ollama <local-model> --checks <review.json>]')
const checks=values.checks ? ['--checks',path.resolve(values.checks)] : []
const root = fs.mkdtempSync(path.join(os.tmpdir(),'issuework-tour-'))
const repo = path.join(root,'repo')
const env = {...process.env, ISSUEWORK_HOME:path.join(root,'state')}
function run(...argv) {
  const result = spawnSync(process.execPath,[cli,...argv],{cwd:root,env,encoding:'utf8',windowsHide:true,timeout:420000,maxBuffer:2**20})
  assert.equal(result.status,0,result.error?.message || result.stderr || result.stdout)
  return result.stdout
}
function get(text,pattern) {
  const match = pattern.exec(text)
  assert.ok(match, text)
  return match[1]
}
const issue = 'Orders of exactly $50 should receive free shipping. Fix the boundary and update the customer policy.'
const fileArgs = ['shipping.mjs','policy.txt','shipping.test.mjs'].flatMap(p=>['--file',p])
try {
  run('demo',repo)
  const hit = run('evidence',repo,'--query','subtotal > 50')
  assert.match(hit,/shipping\.mjs:2/)
  console.log(hit.trim())
  const preview = run('new',repo,'--issue',issue,...fileArgs)
  const id = get(preview,/^Session (\S+)$/m)
  const receipt = get(preview,/^Receipt ([a-f0-9]{64})$/m)
  const hidden = 'independent.test.mjs'
  fs.writeFileSync(path.join(repo,hidden),"import assert from 'node:assert/strict'; import {freeShipping} from './shipping.mjs'; for (const n of [49.99,50,50.01]) assert.equal(freeShipping(n), n >= 50);",{flag:'wx'})
  run('check',id,hidden,'--allow-test')
  assert.match(fs.readFileSync(path.join(repo,'shipping.mjs'),'utf8'),/subtotal > 50/)
  run('approve',id,receipt)
  run('test',id,'shipping.test.mjs','--allow-test')
  console.log('Independent check passed before writing. Approved edit and selected test passed.')

  const at = new Date(Date.now()-1000).toISOString()
  const review = get(run('automation','add',id,'--at',at),/^Job (\S+)$/m)
  const test = get(run('automation','add',id,'--at',at,'--test','shipping.test.mjs','--allow-test'),/^Job (\S+)$/m)
  run('automation','run-due')
  assert.match(run('automation','history',review),/\| ok/)
  assert.match(run('automation','history',test),/\| passed/)
  const recurring = get(run('automation','add',id,'--every','30m'),/^Job (\S+)$/m)
  run('automation','cancel',recurring)
  console.log('Scheduled review and snapshot test completed. Recurring example cancelled.')

  const lesson = get(run('lessons','list',repo),/^([a-f0-9]{32}) pending test-passed /m)
  if (values.ollama) run('lessons','reflect',repo,lesson,'--model',values.ollama)
  console.log(run('lessons','show',repo,lesson).trim())
  run('lessons','accept',repo,lesson,...checks)
  run('undo',id,receipt)
  const nextProvider = values.ollama ? ['--provider','ollama','--model',values.ollama] : []
  const next = run('new',repo,'--issue',issue,...fileArgs,...nextProvider)
  assert.ok(next.includes('Approved project lessons used: ' + lesson),next)
  run('deny',get(next,/^Session (\S+)$/m))
  run('lessons','retire',repo,lesson)
  fs.unlinkSync(path.join(repo,hidden))
  const status = spawnSync('git',['--no-optional-locks','status','--porcelain'],{cwd:repo,encoding:'utf8',windowsHide:true})
  assert.equal(status.status,0)
  assert.equal(status.stdout,'')
  console.log('A later session used the approved lesson. Lesson retired, Git clean. Temporary jobs and sessions removed on exit.')
} finally { fs.rmSync(root,{recursive:true,force:true,maxRetries:3}) }
