import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'

export const MAX_FILE = 128 * 1024
export const hash = value => createHash('sha256').update(value).digest('hex')
const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export function present(value) {
  return String(value).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/gu,
    char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'))
}

export function inside(parent, child) {
  const rel = path.relative(parent, child)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))
}

export function relativeParts(name) {
  if (typeof name !== 'string' || name.length > 400) throw Error('Invalid relative path')
  const parts = name.split('/')
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || /[<>:"\\|?*\x00-\x1f\x7f~]/u.test(part)
      || /[ .]$/u.test(part) || /^\.git$/i.test(part)
      || /^(con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(\.|$)/i.test(part)) {
      throw Error('Invalid or reserved path: ' + name)
    }
  }
  return parts
}

export function canonicalTarget(root, name) {
  const parts = relativeParts(name)
  let target = root
  if (fs.realpathSync.native(root) !== root) throw Error('Repository root changed')
  for (const part of parts) {
    target = path.join(target, part)
    if (fs.lstatSync(target).isSymbolicLink()) throw Error('Linked paths are outside the supported scope: ' + name)
  }
  const real = fs.realpathSync.native(target)
  if (!inside(root, real) || path.relative(target, real) !== '') throw Error('Path redirects outside selected location')
  const stat = fs.statSync(target)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_FILE) throw Error('Expected a small regular file: ' + name)
  return target
}

export function readText(root, name) {
  const bytes = fs.readFileSync(canonicalTarget(root, name))
  if (bytes.includes(0) || bytes.length > MAX_FILE) throw Error('Expected UTF-8 text: ' + name)
  return decode.decode(bytes)
}

function stagePath(root, change) {
  const target = canonicalTarget(root, change.path)
  if (typeof change.stage !== 'string' || !/^\.issuework-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.tmp$/.test(change.stage)) {
    throw Error('Invalid staging filename for ' + change.path)
  }
  return path.join(path.dirname(target), change.stage)
}

export function prepareStage(root, change) {
  // Once journaled, this unused random sibling name is reserved for the
  // operation. A replacement with the identical byte prefix is indistinguishable.
  const intent = { ...change, stage: '.issuework-' + randomUUID() + '.tmp' }
  if (fs.lstatSync(stagePath(root, intent), { throwIfNoEntry: false })) throw Error('Staging filename already in use')
  return intent
}

function stageConflict(change) {
  return Error('Unexpected staging file ' + change.stage + ' for ' + change.path + '. Preserve it and move it aside before retrying.')
}

export function inspectStage(root, change) {
  const filename = stagePath(root, change)
  const stat = fs.lstatSync(filename, { throwIfNoEntry: false, bigint: true })
  if (!stat) return { filename }
  const expected = Buffer.from(change.after)
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > expected.length) throw stageConflict(change)
  const bytes = fs.readFileSync(filename)
  // A write can stop inside a UTF-8 character. Compare bytes, not decoded text.
  if (!expected.subarray(0, bytes.length).equals(bytes)) throw stageConflict(change)
  return { filename, stat, size: bytes.length }
}

function sameFile(left, right) {
  return left && right && left.dev === right.dev && left.ino === right.ino && right.nlink === 1n && right.isFile()
}

export function setText(root, change) {
  const { path: name, before, after } = change
  const target = canonicalTarget(root, name)
  const current = readText(root, name)
  const stage = inspectStage(root, change)
  if (current === after) {
    if (stage.stat) fs.unlinkSync(stage.filename)
    return
  }
  if (current !== before) throw Error('File changed during operation: ' + name)
  const expected = Buffer.from(after)
  const fd = fs.openSync(stage.filename, stage.stat ? 'r+' : 'wx+', 0o600)
  let opened
  try {
    opened = fs.fstatSync(fd, { bigint: true })
    if (stage.stat && !sameFile(stage.stat, opened)) throw stageConflict(change)
    const prefix = fs.readFileSync(fd)
    if (!expected.subarray(0, prefix.length).equals(prefix)) throw stageConflict(change)
    if (prefix.length < expected.length) fs.writeFileSync(fd, expected.subarray(prefix.length))
    fs.fchmodSync(fd, fs.statSync(target).mode & 0o777)
    fs.fsyncSync(fd)
  } finally { fs.closeSync(fd) }
  const ready = inspectStage(root, change)
  if (!sameFile(opened, ready.stat) || ready.size !== expected.length) throw stageConflict(change)
  if (readText(root, name) !== before) throw Error('File changed during operation: ' + name)
  fs.renameSync(stage.filename, target)
}

function gitBinary(cwd) {
  const name = process.platform === 'win32' ? 'git.exe' : 'git'
  for (const entry of (process.env.PATH || '').split(path.delimiter)) {
    const dir = entry.replace(/^"|"$/g, '')
    if (!path.isAbsolute(dir)) continue
    const candidate = path.join(dir, name)
    if (!fs.existsSync(candidate)) continue
    const real = fs.realpathSync.native(candidate)
    if (!inside(cwd, real) && fs.statSync(real).isFile()) return real
  }
  throw Error('Install Git and place its trusted executable on PATH')
}

export function git(args, cwd) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: 'NUL', GIT_TERMINAL_PROMPT: '0', GIT_CEILING_DIRECTORIES: path.dirname(cwd), GIT_ATTR_NOSYSTEM: '1' })
  const result = spawnSync(gitBinary(cwd), ['--no-pager', ...args], { cwd, env, windowsHide: true, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 })
  if (result.error) throw result.error
  return result
}

export function gitRoot(dir) {
  const root = fs.realpathSync.native(path.resolve(dir))
  const result = git(['--no-optional-locks', '-c', 'core.fsmonitor=false', 'rev-parse', '--show-toplevel'], root)
  if (result.status !== 0 || path.relative(root, result.stdout.trimEnd()) !== '') throw Error('Choose the root of a local Git worktree')
  return root
}

export function directoryIdentity(dir) {
  const {dev, ino} = fs.statSync(dir, {bigint: true})
  return dev + '/' + ino
}

export function tempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  try { return fn(dir) } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

export function diff(file) {
  return tempDir('issuework-diff-', dir => {
    fs.writeFileSync(path.join(dir, 'before'), file.before)
    fs.writeFileSync(path.join(dir, 'after'), file.after)
    const r = git(['-c','core.autocrlf=false','diff','--no-index','--no-ext-diff','--no-textconv','--no-color','--text','--','before','after'], dir)
    if (r.status !== 1) throw Error('Git could not generate a diff for ' + file.path)
    const index = r.stdout.indexOf('\n@@ ')
    if (index < 0) throw Error('Git returned no textual hunk for ' + file.path)
    return '--- a/' + file.path + '\n+++ b/' + file.path + r.stdout.slice(index)
  })
}

export function inverse(file, current) {
  if (current === file.after) return file.before
  if (current === file.before) return current
  return tempDir('issuework-merge-', dir => {
    for (const [name, content] of Object.entries({ current, base: file.after, original: file.before })) {
      fs.writeFileSync(path.join(dir, name), content)
    }
    const r = git(['merge-file','--stdout','current','base','original'], dir)
    if (r.status !== 0) throw Error('Undo conflict in ' + file.path + '. Resolve overlapping edits before retrying.')
    return r.stdout
  })
}

