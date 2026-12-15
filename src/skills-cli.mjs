import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { inside, present } from './files.mjs'
import { stateDir } from './store.mjs'

const filename = 'SKILL.md'
const skillName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u
const maxMarkdown = 256 * 1024
const maxPackage = 32 * 1024 * 1024
const maxEntries = 2048
const noFollow = fs.constants.O_NOFOLLOW ?? 0
const nonblock = fs.constants.O_NONBLOCK ?? 0
const help = `Issuework Skills

  skills list [--json]         List installed Skills
  skills show NAME [--json]    Read a Skill and locate its files
  skills install PATH          Copy SKILL.md and its resources
  skills install-markdown PATH NAME
                               Import a Markdown file as a named Skill
  skills catalog FOLDER        Inspect a local catalog
  skills import FOLDER         Install Skills from a local catalog
  skills enable NAME           Include instructions in local chat
  skills disable NAME          Exclude instructions from local chat
  skills delete NAME [--revision SHA]
                               Move an installed Skill to the local Trash
  skills path                  Locate the profile library

Skills start disabled. Review each Skill before enabling it. Local chat uses
active instructions only. Cloud adapters do not attach the library. Earlier
messages can still contain excerpts. Review the context before sharing it.`

function library() {
  return path.join(stateDir(), 'skills')
}

function nameOf(value) {
  if (!value || value.length > 64 || !skillName.test(value)) {
    throw Error('Use lowercase letters, digits and hyphens for the Skill name.')
  }
  return value
}

function requireDirectory(directory, { missing = false } = {}) {
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false })
  if (!stat && missing) return false
  if (!stat?.isDirectory()) throw Error('Expected a regular directory at ' + directory)
  return true
}

function readRegular(file, max) {
  const entry = fs.lstatSync(file)
  if (!entry.isFile()) throw Error('Expected a regular file at ' + file)
  const fd = fs.openSync(file, fs.constants.O_RDONLY | noFollow | nonblock)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.dev !== entry.dev || stat.ino !== entry.ino || stat.size > max) {
      throw Error('Invalid, replaced or oversized file at ' + file)
    }
    const buffer = Buffer.alloc(stat.size + 1)
    let length = 0
    while (length < buffer.length) {
      const count = fs.readSync(fd, buffer, length, buffer.length - length, null)
      if (!count) break
      length += count
    }
    if (length !== stat.size) throw Error('File changed while reading ' + file)
    return buffer.subarray(0, length)
  } finally { fs.closeSync(fd) }
}

function mutateLibrary(change) {
  const dir = library()
  requireDirectory(dir)
  const file = path.join(dir, '.write.sqlite')
  try { fs.closeSync(fs.openSync(file, 'wx', 0o600)) } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
  const stat = fs.lstatSync(file)
  if (!stat.isFile() || stat.nlink !== 1) throw Error('The Skill library lock must be a regular file.')
  // SQLite releases its file lock if the writer exits during a change.
  const db = new DatabaseSync(file, { timeout: 5000 })
  try {
    db.exec('BEGIN IMMEDIATE')
    return change(dir)
  } finally { db.close() }
}

function inspectSkill(directory) {
  requireDirectory(directory)
  const text = new TextDecoder('utf-8', { fatal: true }).decode(readRegular(path.join(directory, filename), maxMarkdown))
  const frontmatter = text.match(/^---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/mu)
  if (!frontmatter || frontmatter.index !== 0) throw Error('Enclose SKILL.md metadata between --- lines at the beginning of the file.')
  const value = frontmatter[1].match(/^name[ \t]*:[ \t]*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s#]+))(?:[ \t]+#[^\r\n]*)?[ \t]*\r?$/mu)
  const name = nameOf(value?.[1] ?? value?.[2] ?? value?.[3])
  const body = text.slice(frontmatter[0].length).trim()
  if (!body) throw Error('Add Markdown instructions to ' + path.join(directory, filename))
  return { name, text, body }
}

function sourceDirectory(input) {
  const source = path.resolve(input)
  const stat = fs.lstatSync(source)
  if (stat.isDirectory()) return fs.realpathSync.native(source)
  if (stat.isFile() && path.basename(source) === filename) return fs.realpathSync.native(path.dirname(source))
  throw Error('Choose a regular SKILL.md or its directory without symbolic links.')
}

function copyPackage(source, destination) {
  let bytes = 0
  let count = 0
  function copy(directory, target, depth) {
    if (depth > 24) throw Error('Too many nested directories.')
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === '.git') continue
      if (++count > maxEntries) throw Error('Too many files in the package.')
      const file = path.join(directory, entry.name)
      const to = path.join(target, entry.name)
      if (entry.isDirectory()) {
        requireDirectory(file)
        fs.mkdirSync(to, { mode: 0o700 })
        copy(file, to, depth + 1)
      } else if (entry.isFile()) {
        const content = readRegular(file, maxPackage - bytes)
        bytes += content.length
        fs.writeFileSync(to, content, { mode: 0o600, flag: 'wx' })
      } else {
        throw Error('Unexpected symbolic link or special file at ' + file)
      }
    }
  }
  copy(source, destination, 0)
}

function installPackage(name, write, source) {
  const dir = library()
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  requireDirectory(dir)
  const canonical = fs.realpathSync.native(dir)
  if (source && (inside(canonical, source) || inside(source, canonical))) {
    throw Error('Keep the package separate from the Skills directory.')
  }
  const target = path.join(dir, name)
  if (fs.lstatSync(target, { throwIfNoEntry: false })) throw Error('Skill already installed · ' + name)
  const temp = fs.mkdtempSync(path.join(dir, '.install-'))
  try {
    write(temp)
    if (inspectSkill(temp).name !== name) throw Error('The Skill name changed during installation.')
    mutateLibrary(() => {
      if (fs.lstatSync(target, { throwIfNoEntry: false })) throw Error('Skill already installed · ' + name)
      const marker = activeMarker(name)
      if (marker) fs.unlinkSync(marker)
      fs.renameSync(temp, target)
    })
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
  return name
}

function install(input) {
  const source = sourceDirectory(input)
  const { name } = inspectSkill(source)
  return installPackage(name, temp => copyPackage(source, temp), source)
}

function installMarkdown(input, id) {
  const name = nameOf(id)
  const source = path.resolve(input)
  if (path.extname(source).toLowerCase() !== '.md') throw Error('Choose a Markdown file with the .md extension.')
  const body = new TextDecoder('utf-8', { fatal: true }).decode(readRegular(source, maxMarkdown - 256)).trim()
  if (!body) throw Error('The Markdown file is empty.')
  return installDraftSkill(name, body, 'Instructions imported from a Markdown file.')
}

export function installDraftSkill(id, body, description) {
  const name = nameOf(id)
  return installPackage(name, temp => {
    const text = `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`
    fs.writeFileSync(path.join(temp, filename), text, { flag: 'wx', mode: 0o600 })
  })
}

function localCatalog(input) {
  const source = sourceDirectory(input)
  if (fs.lstatSync(path.join(source, filename), { throwIfNoEntry: false })) {
    return [{ name: inspectSkill(source).name, source }]
  }
  return fs.readdirSync(source, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
    .map(entry => path.join(source, entry.name))
    .filter(directory => fs.lstatSync(path.join(directory, filename), { throwIfNoEntry: false }))
    .map(directory => ({ name: inspectSkill(directory).name, source: directory }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

function installed() {
  const dir = library()
  if (!requireDirectory(dir, { missing: true })) return []
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name.length <= 64 && skillName.test(entry.name))
    .map(entry => entry.name).sort()
}

function installedSkill(name) {
  const libraryPath = library()
  requireDirectory(libraryPath)
  const directory = path.join(libraryPath, nameOf(name))
  const stat = fs.lstatSync(directory, { bigint: true })
  const info = inspectSkill(directory)
  if (info.name !== name) throw Error('The Skill name does not match its directory · ' + name)
  const revision = createHash('sha256').update(`${stat.dev}:${stat.ino}:${stat.ctimeNs}\n${info.text}`).digest('hex')
  return { ...info, directory, revision }
}

function activationFile(name) {
  const folder = path.join(library(), '.enabled')
  if (!requireDirectory(folder, { missing: true })) return null
  return path.join(folder, name)
}

function isActive(name) {
  const file = activationFile(name)
  return !!file && !!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()
}

function activeMarker(name) {
  const file = activationFile(name)
  const stat = file && fs.lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return null
  if (!stat.isFile()) throw Error('The Skill activation marker must be a regular file.')
  return file
}

function setActive(name, enable) {
  mutateLibrary(dir => {
    installedSkill(name)
    const marker = activeMarker(name)
    if (enable && !marker) {
      const folder = path.join(dir, '.enabled')
      fs.mkdirSync(folder, { mode: 0o700, recursive: true })
      requireDirectory(folder)
      fs.closeSync(fs.openSync(path.join(folder, name), 'wx', 0o600))
    } else if (!enable && marker) {
      fs.unlinkSync(marker)
    }
  })
}

function deleteSkill(name, expectedRevision) {
  return mutateLibrary(dir => {
    const { directory, revision } = installedSkill(name)
    if (expectedRevision && revision !== expectedRevision) throw Error('This Skill changed. Refresh its details before deleting it.')
    const marker = activeMarker(name)
    const trash = path.join(dir, '.trash')
    fs.mkdirSync(trash, { mode: 0o700, recursive: true })
    requireDirectory(trash)
    const slot = fs.mkdtempSync(path.join(trash, `${name}-`))
    const archived = path.join(slot, name)
    const savedMarker = path.join(slot, '.enabled')
    let movedMarker = false
    try {
      if (marker) {
        fs.renameSync(marker, savedMarker)
        movedMarker = true
      }
      fs.renameSync(directory, archived)
    } catch (error) {
      if (movedMarker) fs.renameSync(savedMarker, marker)
      fs.rmdirSync(slot)
      throw error
    }
    return archived
  })
}

export function activeSkillInstructions() {
  return installed().filter(isActive).map(name => {
    const { body } = installedSkill(name)
    return { name, body }
  })
}

export function skillsCommand(args) {
  const json = ['list', 'show'].includes(args[0]) && args.at(-1) === '--json'
  if (json) args = args.slice(0, -1)
  const [action = 'list', value, id, revision] = args
  const sizes = { list: [0, 1], path: [1], '--help': [1], 'install-markdown': [3], delete: [2, 4] }
  const allowed = Object.hasOwn(sizes, action) ? sizes[action] : [2]
  if (!allowed.includes(args.length) || args.some(arg => !arg.trim())) {
    throw Error('Check the arguments with skills --help.')
  }
  switch (action) {
    case '--help': return console.log(help)
    case 'path': return console.log(present(library()))
    case 'list': {
      const names = installed()
      if (json) return console.log(JSON.stringify(names.map(name => ({ name, active: isActive(name) }))))
      if (!names.length) return console.log('No Skills installed. Use skills install PATH.')
      for (const name of names) console.log(`${name}  [${isActive(name) ? 'active locally' : 'inactive'}]`)
      return
    }
    case 'show': {
      const { name, directory, text, revision } = installedSkill(value)
      if (json) return console.log(JSON.stringify({ name, directory, text, revision, active: isActive(name) }))
      return console.log(present(`${name}  [${isActive(name) ? 'active locally' : 'inactive'}]\n${directory}\n\n${text}`))
    }
    case 'install': return console.log(`Installed · ${install(value)}. Activate with skills enable NAME.`)
    case 'install-markdown': return console.log(`Installed · ${installMarkdown(value, id)}. Activate with skills enable NAME.`)
    case 'enable':
    case 'disable':
      setActive(value, action === 'enable')
      return console.log(`${value}  [${action === 'enable' ? 'active locally' : 'inactive'}]`)
    case 'delete': {
      if (args.length === 4 && (id !== '--revision' || !/^[a-f0-9]{64}$/.test(revision))) {
        throw Error('Use skills delete NAME [--revision SHA].')
      }
      const archive = deleteSkill(value, revision)
      return console.log(present(`Skill ${value} moved to the local Trash.\n${archive}`))
    }
    case 'catalog':
    case 'import': {
      const entries = localCatalog(value)
      if (!entries.length) return console.log('No SKILL.md directories in this catalog.')
      for (const { name, source } of entries) {
        if (action === 'catalog') console.log(present(`${name}\t${source}`))
        else if (installed().includes(name)) console.log(`Already installed · ${name}`)
        else console.log(`Installed · ${install(source)}`)
      }
      return
    }
    default: throw Error('Unknown Skills command. Use skills --help.')
  }
}
