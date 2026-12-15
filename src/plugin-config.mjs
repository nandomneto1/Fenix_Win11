import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { parseArgs } from 'node:util'
import { hash, MAX_FILE, present, readText } from './files.mjs'
import { stateDir } from './store.mjs'

export const MCP_MODERN = '2026-07-28'
export const MCP_SESSION_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26']
const configName = 'integrations.json'
const serverName = /^[a-z0-9][a-z0-9_.-]{0,63}$/i
const help = `Issuework plugins

  issuework plugins list [--json]
  issuework plugins show NAME [--json]
  issuework plugins add NAME --url HTTPS_URL [--protocol-version VERSION] [--json]
  issuework plugins enable|disable|delete NAME [--expect-revision HASH] [--json]

Manage named MCP integrations in the current Issuework profile. New plugins
start disabled. Listing and editing plugins are local operations. Enable a
plugin to use it with issuework mcp. Deleting a plugin removes its local entry.
See issuework mcp --help for the supported protocol versions.`

export function publicUrl(input) {
  let url
  try { url = new URL(input) }
  catch { throw Error('Enter a valid public HTTPS URL.') }
  const host = url.hostname
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !host.includes('.') ||
      isIP(host) || host.startsWith('[') || host.endsWith('.') ||
      /(?:^|\.)(?:localhost|local|internal|test|invalid|example|onion|home\.arpa)$/i.test(host)) {
    throw Error('Use a public HTTPS hostname on port 443 without embedded credentials.')
  }
  url.hash = ''
  return url
}

function nameOf(name) {
  if (typeof name !== 'string' || !serverName.test(name)) throw Error('Enter a configured MCP server name.')
  return name
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function configRoot(writing) {
  const directory = stateDir()
  if (writing) fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false })
  if (!stat) return undefined
  if (writing && !stat.isDirectory()) throw Error('Use a regular Issuework profile directory for plugin changes.')
  return fs.realpathSync.native(directory)
}

function readConfig(root) {
  if (!root || !fs.lstatSync(path.join(root, configName), { throwIfNoEntry: false })) return { config: {} }
  const text = readText(root, configName)
  let config
  try { config = JSON.parse(text) }
  catch { throw Error('Repair the invalid JSON in integrations.json before continuing.') }
  if (!isRecord(config) || (Object.hasOwn(config, 'mcp') && !isRecord(config.mcp))) {
    throw Error('Use an object for the integration config and for its mcp property.')
  }
  return { text, config }
}

function serverDetails(server) {
  if (typeof server?.url !== 'string' || server.url.length > 2048) throw Error('Set a public HTTPS URL for that MCP server.')
  const url = publicUrl(server.url)
  if (url.search) throw Error('Configure an MCP endpoint URL without query parameters.')
  const protocolVersion = server.protocolVersion ?? MCP_MODERN
  if (protocolVersion !== MCP_MODERN && !MCP_SESSION_VERSIONS.includes(protocolVersion)) {
    throw Error('Use a supported MCP Streamable HTTP revision. See issuework mcp --help.')
  }
  if (server.enabled !== undefined && typeof server.enabled !== 'boolean') {
    throw Error('Use true or false for the plugin enabled flag.')
  }
  return { enabled: server.enabled ?? true, url: url.href, protocolVersion }
}

function selected(config, name) {
  if (!config.mcp || !Object.hasOwn(config.mcp, name)) throw Error('That MCP server is not configured.')
  return config.mcp[name]
}

function pluginDescription(name, server) {
  const revision = hash(JSON.stringify(server))
  try { return { name, ...serverDetails(server), revision } }
  catch (error) { return { name, enabled: false, url: '', protocolVersion: '', revision, error: error.message } }
}

export function configuredServer(name) {
  const { config } = readConfig(configRoot(false))
  const entry = selected(config, nameOf(name))
  if (entry?.enabled === false) throw Error('That MCP plugin is disabled. Enable it before use.')
  const details = serverDetails(entry)
  return { url: new URL(details.url), version: details.protocolVersion, revision: hash(JSON.stringify(entry)) }
}

function saveConfig(root, previous, config) {
  const contents = JSON.stringify(config, null, 2) + '\n'
  if (Buffer.byteLength(contents) > MAX_FILE) throw Error('The integration config exceeds 128 KiB.')
  const temporary = path.join(root, `.integrations-${randomUUID()}.tmp`)
  const fd = fs.openSync(temporary, 'wx', 0o600)
  try {
    try { fs.writeFileSync(fd, contents); fs.fsyncSync(fd) }
    finally { fs.closeSync(fd) }
    // Detect edits by programs that don't use the SQLite write lock.
    if (readConfig(root).text !== previous) throw Error('Integration configuration changed. Reload the plugin list and retry.')
    fs.renameSync(temporary, path.join(root, configName))
  } finally { fs.rmSync(temporary, { force: true }) }
}

function editConfig(change) {
  const root = configRoot(true)
  const lockPath = path.join(root, '.integrations-lock.sqlite')
  try { fs.closeSync(fs.openSync(lockPath, 'wx', 0o600)) }
  catch (error) { if (error.code !== 'EEXIST') throw error }
  const stat = fs.lstatSync(lockPath)
  if (!stat.isFile() || stat.nlink !== 1) throw Error('Plugin changes require a regular profile lock file.')

  // SQLite releases its cross-process write lock on exit, including a crash.
  const lock = new DatabaseSync(lockPath, { timeout: 5000 })
  try {
    lock.exec('BEGIN IMMEDIATE')
    const { text, config } = readConfig(root)
    const result = change(config)
    saveConfig(root, text, config)
    return result
  } finally { lock.close() }
}

export function pluginsCommand(args, { output = console.log } = {}) {
  if (args.length === 1 && args[0] === '--help') return output(help)
  const { values, positionals } = parseArgs({ args, allowPositionals: true, strict: true, options: {
    json: { type: 'boolean' }, url: { type: 'string' }, 'protocol-version': { type: 'string' },
    'expect-revision': { type: 'string' }
  } })
  const [action = 'list', input, ...extra] = positionals
  const existing = ['enable', 'disable', 'delete'].includes(action)
  if (extra.length || !['list', 'show', 'add', 'enable', 'disable', 'delete'].includes(action) ||
      (action === 'list') !== (input === undefined) ||
      (action !== 'add' && (values.url !== undefined || values['protocol-version'] !== undefined)) ||
      (!existing && values['expect-revision'] !== undefined)) throw Error('See issuework plugins --help.')

  const name = input === undefined ? undefined : nameOf(input)
  let result
  if (action === 'list' || action === 'show') {
    const { config } = readConfig(configRoot(false))
    result = action === 'list'
      ? Object.keys(config.mcp ?? {}).filter(key => serverName.test(key)).sort()
        .map(key => pluginDescription(key, config.mcp[key]))
      : pluginDescription(name, selected(config, name))
  } else if (action === 'add') {
    const entry = serverDetails({ url: values.url, protocolVersion: values['protocol-version'], enabled: false })
    result = editConfig(config => {
      const mcp = config.mcp ??= {}
      if (Object.hasOwn(mcp, name)) throw Error('A plugin with that name already exists.')
      mcp[name] = entry
      return pluginDescription(name, entry)
    })
  } else {
    result = editConfig(config => {
      const entry = selected(config, name)
      const before = pluginDescription(name, entry)
      if (values['expect-revision'] !== undefined && values['expect-revision'] !== before.revision) {
        throw Error('The plugin changed. Reload its details before trying again.')
      }
      if (action === 'delete') {
        delete config.mcp[name]
        return before
      }
      if (action === 'disable' && !isRecord(entry)) return before
      const changed = { ...entry, enabled: action === 'enable' }
      if (action === 'enable') serverDetails(changed)
      config.mcp[name] = changed
      return pluginDescription(name, changed)
    })
  }
  const format = item => `${item.name} [${item.enabled ? 'enabled' : 'disabled'}] ${item.error ?? item.url}`
  if (values.json) return output(JSON.stringify(result, null, 2))
  if (action === 'delete') return output(present(`Deleted plugin ${result.name}.`))
  const plain = action === 'list' ? result.map(format).join('\n') || 'No plugins configured.'
    : `${format(result)}${result.protocolVersion ? `\nProtocol version ${result.protocolVersion}` : ''}`
  return output(present(plain))
}
