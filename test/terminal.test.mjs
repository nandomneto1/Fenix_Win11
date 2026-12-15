import test from 'node:test'
import assert from 'node:assert/strict'
import { terminalManager } from '../src/terminal.mjs'

test('Windows terminal runs an interactive shell with resize and exit', { skip: process.platform !== 'win32', timeout: 15000 }, async t => {
  let output = ''
  const ready = Promise.withResolvers()
  const done = Promise.withResolvers()
  const session = terminalManager(frame => {
    output += frame.data
    if (output.includes('>') || frame.ended) ready.resolve()
    if (frame.ended) done.resolve()
  })
  t.after(() => session.close())
  const id = 'cmd'
  await session.handle({ id, options: { action: 'start' } })
  await ready.promise
  await session.handle({ id, options: { action: 'resize', cols: 110, rows: 30 } })
  await session.handle({ id, text: 'set /a 123*456 & exit\r' })
  await done.promise
  assert.match(output, /56088/)
  await assert.rejects(session.handle({ id, text: 'exit\r' }), /Start a terminal/)
})

test('integrated Issuework displays help and exits inside ConPTY', {skip: process.platform !== 'win32',timeout:20000}, async t => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const home = mkdtempSync(path.join(tmpdir(),'terminal-'))
  process.env.ISSUEWORK_HOME = home
  process.env.FENIX_VAULT = home
  const done = Promise.withResolvers()
  let output = ''
  let sent = false
  let exit = false
  const id = 'issuework'
  const session = terminalManager(frame => {
    output += frame.data
    if (!sent && /Message/.test(output)) {
      sent = true
      session.handle({id,text:'/help\r'}).catch(done.reject)
    }
    if (sent && !exit && output.includes('/issuework')) {
      exit = true
      session.handle({id,text:'/exit\r'}).catch(done.reject)
    }
    if (frame.ended) done.resolve()
  })
  t.after(() => {
    session.close()
    rmSync(home,{recursive:true,force:true})
  })
  await session.handle({id,options:{action:'start',cols:130,rows:42}})
  await done.promise
  assert.ok(sent && exit)
  assert.match(output,/\/branch/)
})
