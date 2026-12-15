import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { activeSkillInstructions, skillsCommand } from '../src/skills-cli.mjs'

test('desktop skills API shares the CLI library, keeps Markdown intact and reports activation', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-json-'))
  const before = process.env.ISSUEWORK_HOME
  process.env.ISSUEWORK_HOME = path.join(dir, 'profile')
  t.after(() => {
    if (before === undefined) delete process.env.ISSUEWORK_HOME
    else process.env.ISSUEWORK_HOME = before
    fs.rmSync(dir, { recursive: true, force: true })
  })
  let out
  t.mock.method(console, 'log', value => { out = value })
  function read(...args) {
    skillsCommand([...args, '--json'])
    return JSON.parse(out)
  }
  assert.deepEqual(read('list'), [])
  const source = path.join(dir, 'pasta com acento ç')
  fs.mkdirSync(source)
  const text = '---\nname: exemplo\n---\n# Ação\nUse <b>texto</b> & "aspas".\n'
  fs.writeFileSync(path.join(source, 'SKILL.md'), text)
  skillsCommand(['install', path.join(source, 'SKILL.md')])
  assert.deepEqual(read('list'), [{ name: 'exemplo', active: false }])
  skillsCommand(['enable', 'exemplo'])
  const directory = path.join(process.env.ISSUEWORK_HOME, 'skills', 'exemplo')
  const { revision, ...detail } = read('show', 'exemplo')
  assert.match(revision, /^[a-f0-9]{64}$/)
  assert.deepEqual(detail, { name: 'exemplo', active: true, text, directory })
  skillsCommand(['disable', 'exemplo'])
  assert.equal(read('show', 'exemplo').active, false)
  skillsCommand(['list'])
  assert.equal(out, 'exemplo  [inactive]')
  assert.throws(() => read('show'), /arguments/)
  assert.throws(() => read('show', '../other'), /name/)
})

test('Skill deletion archives the selected revision and a reinstall starts disabled', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-delete-'))
  const home = path.join(dir, 'profile')
  const before = process.env.ISSUEWORK_HOME
  process.env.ISSUEWORK_HOME = home
  t.after(() => {
    if (before === undefined) delete process.env.ISSUEWORK_HOME
    else process.env.ISSUEWORK_HOME = before
    fs.rmSync(dir, { recursive: true, force: true })
  })
  let out
  t.mock.method(console, 'log', value => { out = value })
  function read(...args) {
    skillsCommand([...args, '--json'])
    return JSON.parse(out)
  }
  const source = path.join(dir, 'package')
  fs.mkdirSync(source)
  const text = '---\nname: example\n---\nOriginal instructions.\n'
  fs.writeFileSync(path.join(source, 'SKILL.md'), text)
  fs.writeFileSync(path.join(source, 'resource.txt'), 'Keep this file too.\n')
  skillsCommand(['install', source])
  skillsCommand(['enable', 'example'])
  const { directory, revision } = read('show', 'example')
  const original = path.join(directory, 'SKILL.md')
  const edited = text + 'Read the resource.\n'
  fs.writeFileSync(original, edited)
  assert.throws(() => skillsCommand(['delete', 'example', '--revision', revision]), /Skill changed/)
  assert.throws(() => skillsCommand(['delete', '../package']), /Skill name/)
  const current = read('show', 'example')
  if (process.platform !== 'win32') {
    const trash = path.join(home, 'skills', '.trash')
    fs.symlinkSync(source, trash, 'dir')
    assert.throws(() => skillsCommand(['delete', 'example']), /Expected a regular directory/)
    assert.equal(read('show', 'example').active, true)
    fs.unlinkSync(trash)
  }

  const rename = fs.renameSync
  const fail = t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === directory) throw Error('Synthetic archive write failure')
    rename(from, to)
  })
  assert.throws(() => skillsCommand(['delete', 'example']), /Synthetic archive write failure/)
  fail.mock.restore()
  assert.equal(read('show', 'example').active, true)
  assert.equal(fs.readFileSync(original, 'utf8'), edited)

  skillsCommand(['delete', 'example', '--revision', current.revision])
  const archive = out.split('\n')[1]
  assert.ok(path.relative(path.join(home, 'skills', '.trash'), archive).endsWith(path.sep + 'example'))
  assert.equal(fs.readFileSync(path.join(archive, 'SKILL.md'), 'utf8'), edited)
  assert.equal(fs.readFileSync(path.join(archive, 'resource.txt'), 'utf8'), 'Keep this file too.\n')
  assert.equal(fs.readFileSync(path.join(source, 'SKILL.md'), 'utf8'), text)
  assert.deepEqual(read('list'), [])
  assert.deepEqual(activeSkillInstructions(), [])
  assert.throws(() => skillsCommand(['enable', 'example']), /ENOENT/)
  skillsCommand(['install', source])
  assert.equal(read('show', 'example').active, false)
  assert.throws(() => skillsCommand(['delete', 'example', '--revision', current.revision]), /Skill changed/)
})
