import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { projectRequest as run, sources } from '../src/projects-win.mjs'
import { commandPanel } from '../src/command-panel.mjs'

test('Code projects, multi-file import, versioning and stale saves', async t => {
  process.env.ISSUEWORK_HOME = fs.mkdtempSync(path.join(os.tmpdir(),'project-check-'))
  t.after(() => fs.rmSync(process.env.ISSUEWORK_HOME,{recursive:true,force:true}))
  const list = () => run({options:{action:'list'}})
  const create = options => run({options:{action:'create',...options}})
  const { boards } = await list()
  assert.equal(Object.keys(boards).length,8)
  for (const board of Object.keys(boards)) {
    const p = await create({board})
    assert.deepEqual(p.files,['src/main.cpp','test/test_board/test_main.cpp','platformio.ini'])
    assert.ok(fs.readFileSync(path.join(p.dir,'platformio.ini'),'utf8').includes('board = ' + board))
  }
  const py = await create({})
  const options = { file:py.entry,action:'read' }
  const first = await run({id:py.id,options})
  const save = text => run({id:py.id,text,options:{...options,action:'save',revision:first.revision}})
  await save('print(1)')
  await assert.rejects(save('print(2)'), /changed/)
  const added = await create({previous:py.id,extra:'lib/example.py'})
  assert.equal((await run({id:added.id,options})).text,'print(1)')
  assert.deepEqual((await list()).projects.length,10)
  const project = await create({answer:'~~~js filename=app.js\nconst answer = 42\n~~~\n~~~ini filename=platformio.ini\nextra_scripts = unknown\n~~~'})
  assert.deepEqual(project.files,['app.js','platformio.ini.review'])
  for (const file of ['../x','C:/x','CON.txt','a/.git/config','test.exe','a\\b','file:stream'])
    assert.throws(() => sources('~~~js filename='+file+'\nhello\n~~~'),/relative/)
})

test('local commands respect private mode and redact saved output', {skip: process.platform !== 'win32'}, async t => {
  process.env.ISSUEWORK_HOME = fs.mkdtempSync(path.join(os.tmpdir(),'commands-check-'))
  t.after(() => fs.rmSync(process.env.ISSUEWORK_HOME,{recursive:true,force:true}))
  const panel = commandPanel(() => {})
  const id = 'synthetic'
  const history = () => panel.handle({ id,options:{action:'history'} })
  assert.match((await panel.handle({id,text:'17 * 23',options:{}})).output,/391/)
  assert.equal((await history()).length,0)
  await panel.handle({id,text:"Write-Output 'token=synthetic'",options:{save:true}})
  assert.equal((await history()).length,1)
  assert.doesNotMatch(JSON.stringify(await history()),/synthetic/)
})

test('chat code handoff preserves source revisions and ambiguous board choices', async t => {
  const { routeReply } = await import('../src/projects-win.mjs')
  process.env.ISSUEWORK_HOME = fs.mkdtempSync(path.join(os.tmpdir(),'handoff-'))
  t.after(() => fs.rmSync(process.env.ISSUEWORK_HOME,{recursive:true,force:true}))
  const first = await routeReply('sample', 1, 'Create a Pico 2 W project', '~~~cpp filename=src/main.cpp\nvoid setup() {}\nvoid loop() {}\n~~~')
  const second = await routeReply('sample', 2, 'Update this example', '~~~cpp filename=src/main.cpp\nvoid setup() {}\nvoid loop() { delay(10); }\n~~~')
  const third = await routeReply('sample', 3, 'New project for ESP32', '~~~cpp\nvoid setup() {}\nvoid loop() {}\n~~~')
  const { projects } = await run({options:{action:'list'}})
  const item = id => projects.find(p=>p.id === id)
  assert.equal(item(first).board,'rpipico2w')
  assert.equal(item(second).previous,first)
  assert.equal(item(third).board,undefined)
  const source = id => fs.readFileSync(path.join(item(id).dir,'src/main.cpp'),'utf8')
  assert.doesNotMatch(source(first),/delay/)
  assert.match(source(second),/delay/)
})

test('repository inspector separates staged and working changes without changing the index', async t => {
  const { inspectRepository } = await import('../src/inspector.mjs')
  const { execFileSync } = await import('node:child_process')
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(),'inspect-'))
  t.after(() => fs.rmSync(cwd,{recursive:true,force:true}))
  const git = (...args) => execFileSync('git',args,{cwd,windowsHide:true})
  git('init','-q')
  const file = 'source file.txt'
  fs.writeFileSync(path.join(cwd,file),'first\n')
  git('add','--',file)
  fs.writeFileSync(path.join(cwd,file),'second\n')
  const index = () => fs.readFileSync(path.join(cwd,'.git/index'))
  const before = index()
  assert.equal((await inspectRepository(cwd)).changes[0].name,file)
  const diff = await inspectRepository(cwd,file)
  assert.match(diff,/Staged[\s\S]*\+first[\s\S]*Working tree[\s\S]*\+second/)
  await assert.rejects(inspectRepository(cwd,'../other'),/Refresh/)
  assert.deepEqual(index(),before)
})

test('read-only chat tools list and read workspace files on Windows', async t => {
  const { projectRead } = await import('../src/cloud-stream.mjs')
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'workspace-'))
  t.after(() => fs.rmSync(home,{recursive:true,force:true}))
  const folder = path.join(home,'project')
  fs.mkdirSync(folder)
  fs.writeFileSync(path.join(folder,'example.md'),'local')
  fs.writeFileSync(path.join(home,'other.md'),'outside')
  assert.deepEqual(JSON.parse(projectRead(folder,'.')),['example.md'])
  assert.equal(projectRead(folder,'example.md'),'local')
  assert.throws(()=>projectRead(folder,'../other.md'))
  assert.throws(()=>projectRead(folder,'example.md:hidden'))
  fs.linkSync(path.join(home,'other.md'),path.join(folder,'alias'))
  assert.throws(()=>projectRead(folder,'alias'))
})
