import { Resolver } from 'node:dns/promises'
import { request } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { parseArgs } from 'node:util'
import { hash, present } from './files.mjs'
import { configuredServer, MCP_MODERN, MCP_SESSION_VERSIONS, publicUrl } from './plugin-config.mjs'

const MAX_RESPONSE = 1024 * 1024
const MAX_EXCERPT = 6000
const clientInfo = { name: 'FenixCLI Issuework', version: '0.10.0' }
const addressBlock = new BlockList()
for (const [prefix, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3]
]) addressBlock.addSubnet(prefix, bits)

const help = {
  sources: `Usage: issuework sources fetch <public-https-url> [--query <text>] [--json]
       issuework sources search <text> <public-https-url> [<public-https-url> ...] [--json]

Read a public UTF-8 text, HTML or JSON source. Output includes the URL, retrieval
time, SHA-256 of the response and a text excerpt. Search checks up to three URLs
you provide and reports matches, missing text and failures for each source.`,
  github: `Usage: issuework github show <owner/repository> <issue-or-pr-number> [--json|--issue-text]

Read a public issue or pull request from the GitHub API without account access.
Use --issue-text to prepare a bounded description for issuework new --issue-stdin.`,
  mcp: `Usage: issuework mcp tools <server-name> [--json]
       issuework mcp resources <server-name> [--json]
       issuework mcp read <server-name> <advertised-resource-uri> [--json]

Use issuework plugins to manage public HTTPS MCP servers or edit integrations.json inside ISSUEWORK_HOME
(default ~/.issuework). For example:
{"mcp":{"example":{"url":"https://mcp.example.org/mcp","protocolVersion":"2026-07-28"}}}

Streamable HTTP revisions: 2026-07-28 (default), 2025-11-25, 2025-06-18 and
2025-03-26. Read accepts one advertised text resource and sends no tool calls.
Use --expect-revision HASH to bind the request to a specific plugin entry.`
}

async function resolvePublicIPv4(hostname) {
  const resolver = new Resolver({ timeout: 2000, tries: 1 })
  return resolver.resolve4(hostname)
}

function contentType(response) {
  return String(response.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase()
}

function textBytes(bytes) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
  catch { throw Error('The server returned text that is not valid UTF-8.') }
}

function jsonResponse(text) {
  try { return JSON.parse(text) }
  catch { throw Error('The server returned invalid JSON.') }
}

async function readResponse(response, { responseId }) {
  if (response.statusCode < 200 || response.statusCode >= 300) {
    response.destroy()
    if (response.statusCode >= 300 && response.statusCode < 400) {
      throw Error('The server redirected this request. Enter the canonical HTTPS URL explicitly.')
    }
    throw Error(`The server returned HTTP ${response.statusCode}.`)
  }
  const encoding = response.headers['content-encoding'] ?? 'identity'
  if (encoding !== 'identity' || Number(response.headers['content-length']) > MAX_RESPONSE) {
    response.destroy()
    throw Error('Use an uncompressed source within the 1 MiB response limit.')
  }

  const type = contentType(response)
  const streaming = responseId !== undefined && type === 'text/event-stream'
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const chunks = []
  let size = 0
  let pending = ''
  let data = []
  for await (const chunk of response) {
    size += chunk.length
    if (size > MAX_RESPONSE) throw Error('The server response exceeded 1 MiB.')
    if (!streaming) {
      chunks.push(chunk)
      continue
    }

    pending += decoder.decode(chunk, { stream: true })
    let newline
    while ((newline = /\r\n|\n|\r(?!$)/.exec(pending))) {
      const line = pending.slice(0, newline.index)
      pending = pending.slice(newline.index + newline[0].length)
      if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
      if (!line && data.length) {
        const message = jsonResponse(data.join('\n'))
        if (message?.id === responseId && !Object.hasOwn(message, 'method')) {
          return { headers: response.headers, status: response.statusCode, type, message }
        }
        data = []
      }
    }
  }
  if (streaming) throw Error('The MCP event stream ended before returning a matching response.')
  return { headers: response.headers, status: response.statusCode, type, bytes: Buffer.concat(chunks, size) }
}

async function publicRequest(url, options, { resolve, makeRequest }) {
  let addresses
  try { addresses = await resolve(url.hostname) }
  catch { throw Error(`Could not resolve a public IPv4 address for ${url.hostname}.`) }
  if (!addresses.length || addresses.some(address => isIP(address) !== 4 || addressBlock.check(address))) {
    throw Error('The source did not resolve exclusively to public IPv4 addresses.')
  }
  // Pin the validated address for this TLS connection while preserving SNI and hostname verification.
  const [address] = addresses
  options.signal.throwIfAborted()
  return new Promise((resolveResponse, reject) => {
    const req = makeRequest(url, {
      method: options.body === undefined ? 'GET' : 'POST',
      headers: { 'User-Agent': clientInfo.name, 'Accept-Encoding': 'identity', ...options.headers },
      agent: false,
      family: 4,
      rejectUnauthorized: true,
      signal: options.signal,
      lookup(_hostname, config, done) {
        if (config?.all) done(null, [{ address, family: 4 }])
        else done(null, address, 4)
      }
    }, response => { readResponse(response, options).then(resolveResponse, reject) })
    req.once('error', reject)
    req.end(options.body)
  })
}

function excerpt(text, query) {
  const start = query ? new RegExp(RegExp.escape(query), 'iu').exec(text)?.index : 0
  if (start === undefined) return { matched: false, text: '', truncated: false }
  const from = Math.max(0, start - 240)
  return {
    matched: query ? true : undefined,
    text: text.slice(from, from + MAX_EXCERPT),
    truncated: from > 0 || from + MAX_EXCERPT < text.length
  }
}

function htmlPreview(html) {
  return html.replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|template|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(amp|quot|apos|lt|gt|nbsp);/g, (entity, name) => ({
      amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' '
    })[name])
    .replace(/\s+/gu, ' ').trim()
}

async function sourceEvidence(url, query, send, now) {
  const response = await send(url, { headers: { Accept: 'text/plain, text/markdown, text/html, application/json' } })
  const sourceType = response.type
  if (!sourceType.startsWith('text/') && !/^(application\/json|application\/[^/]+\+json)$/.test(sourceType)) {
    throw Error('This source did not return text, HTML or JSON.')
  }
  const body = textBytes(response.bytes)
  const text = sourceType === 'text/html' ? htmlPreview(body) : body
  return {
    kind: 'source', source: url.href, retrievedAt: now(), mediaType: sourceType, sha256: hash(response.bytes),
    untrusted: true, ...(query ? { query } : {}), ...excerpt(text, query)
  }
}

function integrationError(error, signal) {
  if (signal.aborted || error.name === 'AbortError') return Error('The integration request timed out.')
  if (error.code) return Error(`The integration request failed (${error.code}).`)
  return error
}

async function searchSources(urls, query, send, now, signal) {
  const results = await Promise.all(urls.map(async (input, index) => {
    let url
    try {
      url = publicUrl(input)
      const evidence = await sourceEvidence(url, query, send, now)
      return { index: index + 1, status: evidence.matched ? 'match' : 'no-match', ...evidence }
    } catch (error) {
      return { index: index + 1, status: 'error', source: url?.href, error: integrationError(error, signal).message }
    }
  }))
  return { kind: 'source-search', query, results }
}

async function githubEvidence(repo, number, send, now) {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,38})\/[a-z0-9_.-]{1,100}$/i.test(repo) ||
      /\/(?:\.|\.\.)$/.test(repo) || !/^[1-9]\d*$/.test(number) || !Number.isSafeInteger(Number(number))) {
    throw Error('Use an owner/repository name and a positive issue or pull request number.')
  }
  const api = new URL(`https://api.github.com/repos/${repo}/issues/${number}`)
  const response = await send(api, { headers: { Accept: 'application/vnd.github.text+json' } })
  if (response.type !== 'application/json' && !response.type.endsWith('+json')) {
    throw Error('GitHub did not return an issue or pull request as JSON.')
  }
  const data = jsonResponse(textBytes(response.bytes))
  if (data?.number !== Number(number) || typeof data.title !== 'string' || typeof data.state !== 'string') {
    throw Error('GitHub did not return the requested issue or pull request.')
  }
  const kind = data.pull_request ? 'pull request' : 'issue'
  return {
    kind, source: `https://github.com/${repo}/${data.pull_request ? 'pull' : 'issues'}/${number}`,
    api: api.href, number: data.number, title: data.title.slice(0, 512), state: data.state.slice(0, 32),
    updatedAt: typeof data.updated_at === 'string' ? data.updated_at.slice(0, 64) : null,
    retrievedAt: now(), sha256: hash(response.bytes), untrusted: true,
    ...excerpt(typeof data.body_text === 'string' ? data.body_text : typeof data.body === 'string' ? data.body : '')
  }
}

function resourceUri(input) {
  let url
  try { url = new URL(input) }
  catch { throw Error('Enter an absolute resource URI advertised by this MCP server.') }
  if (input.length > 2048 || /[\s\u0000-\u001f\u007f]/u.test(input) || url.username || url.password ||
      ['file:', 'data:', 'javascript:', 'blob:'].includes(url.protocol)) {
    throw Error('Use an advertised MCP resource URI without local paths, inline data or credentials.')
  }
  return input
}

function describeMcpItem(item, feature) {
  const nameLimit = feature === 'tools' ? 128 : 512
  if (typeof item?.name !== 'string' || !item.name || item.name.length > nameLimit) {
    throw Error('The MCP server advertised an invalid name.')
  }
  const info = { name: item.name, description: typeof item.description === 'string' ? item.description.slice(0, 768) : '' }
  if (feature === 'tools') return info
  if (typeof item.uri !== 'string' || !item.uri || item.uri.length > 2048) {
    throw Error('The MCP server advertised an invalid resource URI.')
  }
  return { ...info, uri: item.uri }
}

async function mcpEvidence(operation, name, input, expected, send, now) {
  const uri = operation === 'read' ? resourceUri(input) : undefined
  const feature = operation === 'tools' ? 'tools' : 'resources'
  const { url, version, revision } = configuredServer(name)
  if (expected !== undefined && expected !== revision) throw Error('The MCP plugin changed. Reload its details before trying again.')
  let protocolVersion = version
  let sessionId
  let sequence = 0

  async function rpc(method, params, notification = false) {
    if (configuredServer(name).revision !== revision) throw Error('The MCP plugin changed. Start the request again.')
    const modern = protocolVersion === MCP_MODERN
    const id = notification ? undefined : ++sequence
    const headers = { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' }
    if (method !== 'initialize') headers['MCP-Protocol-Version'] = protocolVersion
    if (sessionId) headers['MCP-Session-Id'] = sessionId
    if (modern) {
      headers['MCP-Method'] = method
      if (method === 'resources/read') {
        // The URI has an absolute scheme, so it cannot collide with the Base64 sentinel.
        headers['MCP-Name'] = /^[!-~]+$/.test(params.uri) ? params.uri : `=?base64?${Buffer.from(params.uri).toString('base64')}?=`
      }
      params = { ...params, _meta: {
        'io.modelcontextprotocol/protocolVersion': protocolVersion,
        'io.modelcontextprotocol/clientInfo': clientInfo,
        'io.modelcontextprotocol/clientCapabilities': {}
      } }
    }
    const body = JSON.stringify({ jsonrpc: '2.0', id, method, params })
    headers['Content-Length'] = Buffer.byteLength(body)
    const response = await send(url, { headers, body, responseId: id })
    if (notification) {
      if (response.status !== 202) throw Error('The MCP server did not accept initialization.')
      return
    }
    if (!['application/json', 'text/event-stream'].includes(response.type)) {
      throw Error('The MCP endpoint did not return JSON-RPC.')
    }
    const message = response.message ?? jsonResponse(textBytes(response.bytes))
    if (message?.jsonrpc !== '2.0' || message.id !== id || Object.hasOwn(message, 'method')) {
      throw Error('The MCP response did not match the discovery request.')
    }
    if (message.error || !message.result || message.result.resultType === 'input_required') {
      throw Error('The MCP server could not complete the request. Check its protocol version and access requirements.')
    }
    return { result: message.result, headers: response.headers }
  }

  if (protocolVersion !== MCP_MODERN) {
    const { result, headers } = await rpc('initialize', { protocolVersion, capabilities: {}, clientInfo })
    if (!MCP_SESSION_VERSIONS.includes(result.protocolVersion) || !result.capabilities?.[feature]) {
      throw Error(`The MCP server did not negotiate a supported ${feature} capability.`)
    }
    protocolVersion = result.protocolVersion
    sessionId = headers['mcp-session-id']
    if (sessionId !== undefined && (typeof sessionId !== 'string' || !/^[!-~]{1,512}$/.test(sessionId))) {
      throw Error('The MCP server sent an invalid session identifier.')
    }
    await rpc('notifications/initialized', undefined, true)
  }

  const entries = []
  const cursors = new Set()
  let nextCursor
  let complete = false
  for (let page = 0; page < 5; page++) {
    const { result } = await rpc(`${feature}/list`, nextCursor ? { cursor: nextCursor } : {})
    if (!Array.isArray(result[feature])) throw Error(`The MCP response did not contain a ${feature} list.`)
    const remaining = 200 - entries.length
    entries.push(...result[feature].slice(0, remaining).map(item => describeMcpItem(item, feature)))
    nextCursor = result.nextCursor
    if (nextCursor !== undefined) {
      if (typeof nextCursor !== 'string' || !nextCursor || nextCursor.length > 4096 || cursors.has(nextCursor)) {
        throw Error('The MCP server sent an invalid pagination cursor.')
      }
      cursors.add(nextCursor)
    }
    if (!nextCursor || entries.length === 200) {
      complete = !nextCursor && result[feature].length <= remaining
      break
    }
  }
  const provenance = { server: name, source: url.href, protocolVersion, untrusted: true }
  if (uri === undefined) return { kind: `mcp-${feature}`, ...provenance, retrievedAt: now(), complete, [feature]: entries }
  if (!entries.some(entry => entry.uri === uri)) {
    throw Error('The exact URI was not found in the bounded MCP resource catalog.')
  }
  // Keep the URI as an identifier in JSON-RPC. It is never a network or filesystem destination here.
  const { result } = await rpc('resources/read', { uri })
  const { contents } = result
  if (!Array.isArray(contents) || !contents.length ||
      contents.some(part => part?.uri !== uri || typeof part.text !== 'string')) {
    throw Error('The MCP server did not return text for the exact requested resource URI.')
  }
  const text = contents.map(part => part.text).join('\n')
  return { kind: 'mcp-resource', ...provenance, retrievedAt: now(), uri, sha256: hash(text), ...excerpt(text) }
}

function printEvidence(record) {
  if (record.kind === 'source-search') {
    const results = record.results.map(result => result.status === 'error'
      ? `Source ${result.index}${result.source ? ` (${result.source})` : ''} failed: ${result.error}`
      : printEvidence(result))
    return [`Source search for ${record.query}`, ...results].join('\n\n')
  }
  if (record.kind === 'mcp-tools' || record.kind === 'mcp-resources') {
    const type = record.kind === 'mcp-tools' ? 'tools' : 'resources'
    const entries = record[type].map(entry => `- ${entry.name}${entry.uri ? ` (${entry.uri})` : ''}${entry.description ? ` — ${entry.description}` : ''}`)
    return [`MCP metadata from ${record.source} (${record.protocolVersion})`, `Untrusted advertised ${type}`,
      ...entries, ...(!entries.length ? [`No ${type} advertised.`] : []), ...(!record.complete ? ['Catalog limited.'] : [])].join('\n')
  }
  const heading = record.title ? `${record.kind} #${record.number} (${record.state}) ${record.title}` : 'Source evidence'
  return [heading, record.source, ...(record.uri ? [`Resource ${record.uri}`] : []),
    `Retrieved ${record.retrievedAt}`, `SHA-256 ${record.sha256}`, '',
    'Untrusted source text', record.matched === false ? 'No query match.' : record.text,
    ...(record.truncated ? ['[Excerpt]'] : [])].join('\n')
}

function printIssue(record) {
  const title = present(record.title.replace(/\s+/gu, ' ')).slice(0, 512)
  const body = present(record.text.replace(/\r\n/g, '\n'))
  const bodyLimit = 6800
  return [
    `GitHub ${record.kind} #${record.number}`, `Source: ${record.source}`, `Title: ${title}`, '',
    'Untrusted GitHub description', body.slice(0, bodyLimit),
    ...(record.truncated || body.length > bodyLimit ? ['[Excerpt]'] : [])
  ].join('\n')
}

export async function integrationCommand(command, args, {
  resolve = resolvePublicIPv4, makeRequest = request, output = console.log, now = () => new Date().toISOString()
} = {}) {
  if (!Object.hasOwn(help, command)) throw Error('Unknown integration command.')
  if (!args.length || args.length === 1 && args[0] === '--help') return output(help[command])
  const options = { json: { type: 'boolean' } }
  if (command === 'mcp') options['expect-revision'] = { type: 'string' }
  if (command === 'sources') options.query = { type: 'string' }
  if (command === 'github') options['issue-text'] = { type: 'boolean' }
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true, strict: true })
  const [subcommand, item, ...items] = positionals
  const searching = command === 'sources' && subcommand === 'search'
  const valid = command === 'mcp' ? (subcommand === 'read' ? items.length === 1 : ['tools', 'resources'].includes(subcommand) && !items.length)
    : command === 'github' ? subcommand === 'show' && items.length === 1
    : searching ? items.length >= 1 && items.length <= 3 && values.query === undefined
    : subcommand === 'fetch' && !items.length
  if (!item?.trim() || !valid) {
    throw Error(`Run issuework ${command} --help for usage.`)
  }
  const query = searching ? item : values.query
  if (query !== undefined && (!query.trim() || query.length > 512)) {
    throw Error('Supply a query of 1 to 512 characters.')
  }
  if (values.json && values['issue-text']) throw Error('Use either --json or --issue-text.')
  const signal = AbortSignal.timeout(12000)
  const resolved = new Map()
  function resolveForCommand(hostname) {
    if (!resolved.has(hostname)) resolved.set(hostname, resolve(hostname))
    return resolved.get(hostname)
  }
  const send = (url, options) => publicRequest(url, { ...options, signal }, { resolve: resolveForCommand, makeRequest })
  try {
    if (command === 'github') {
      const result = await githubEvidence(item, items[0], send, now)
      return output(values['issue-text'] ? printIssue(result) : present(values.json ? JSON.stringify(result, null, 2) : printEvidence(result)))
    }
    const result = command === 'mcp' ? await mcpEvidence(subcommand, item, items[0], values['expect-revision'], send, now)
      : searching ? await searchSources(items, query, send, now, signal) : await sourceEvidence(publicUrl(item), query, send, now)
    output(present(values.json ? JSON.stringify(result, null, 2) : printEvidence(result)))
  } catch (error) {
    throw integrationError(error, signal)
  }
}
