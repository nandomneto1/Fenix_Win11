import { parseArgs } from 'node:util'
import { git, gitRoot, present, readText } from './files.mjs'

const maxFiles = 512
const maxBytes = 4 * 1024 * 1024
const maxResults = 20
const perFile = 4
const noise = /(?:^|\/)(?:node_modules|vendor|dist|build|coverage|\.next|\.cache)(?:\/|$)|(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock)$|\.(?:min\.(?:js|css)|map)$/iu

function candidates(root, selected) {
  let listing
  try {
    listing = git(['--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false',
      'ls-files', '--cached', '--deduplicate', '-z', '--', ...selected], root)
  } catch (error) {
    if (error.code === 'ENOBUFS') throw Error('The Git index listing exceeds 4 MiB. Narrow the search with --file.')
    throw error
  }
  if (listing.status !== 0) throw Error('Could not list tracked files in the requested scope.')
  const names = new Set()
  let limited = false
  for (const [name] of listing.stdout.matchAll(/[^\0]+/gu)) {
    if (name.includes('\ufffd') || (!selected.length && noise.test(name))) continue
    if (selected.length && !selected.includes(name)) continue
    if (names.size === maxFiles) { limited = true; break }
    names.add(name)
  }
  for (const name of selected) {
    if (!names.has(name)) throw Error('Expected an exact tracked file path: ' + present(name))
  }
  return { names: selected.length ? selected : [...names], limited }
}

function snippet(line, hit) {
  const start = Math.max(0, hit.index - 48)
  const end = Math.min(line.length, hit.index + hit[0].length + 88)
  const escaped = text => present(text).replaceAll('\t', '\\t')
  const before = escaped(line.slice(start, hit.index)).slice(-64)
  const after = escaped(line.slice(hit.index + hit[0].length, end)).slice(0, 120)
  return (start ? '…' : '') + before + escaped(hit[0]) + after + (end < line.length ? '…' : '')
}

export function evidenceCommand(args) {
  const parsed = parseArgs({ args, allowPositionals: true, tokens: true, options: {
    query: { type: 'string' }, file: { type: 'string', multiple: true }
  } })
  const {query, file = []} = parsed.values
  if (parsed.positionals.length !== 1 || parsed.tokens.filter(t => t.kind === 'option' && t.name === 'query').length !== 1
    || !query?.trim() || query.length > 160 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(query)) {
    throw Error('Use evidence <repo> --query "literal text" [--file <tracked-path> ...]. Choose 1–160 printable characters.')
  }
  if (file.length > 16 || file.some(name => !name.trim())) throw Error('Supply up to 16 nonempty --file paths.')
  const selected = [...new Set(file)]
  const root = gitRoot(parsed.positionals[0])
  const {names, limited} = candidates(root, selected)
  const needle = new RegExp(RegExp.escape(query), 'iu')
  const rows = []
  let files = 0, bytes = 0, matches = 0, skipped = 0, byteLimited = false
  for (const name of names) {
    let text
    try { text = readText(root, name) } catch (error) {
      if (selected.length) throw error
      skipped++
      continue
    }
    const size = Buffer.byteLength(text)
    if (bytes + size > maxBytes) { byteLimited = true; break }
    files++
    bytes += size
    let fileHits = 0
    const lines = text.split(/\r\n|\n|\r/u)
    for (let i = 0; i < lines.length; i++) {
      const hit = needle.exec(lines[i])
      if (!hit) continue
      matches++
      fileHits++
      if (rows.length < maxResults && fileHits <= perFile) {
        rows.push(present(name) + ':' + (i + 1) + '  ' + snippet(lines[i], hit))
      }
    }
  }
  const summary = matches ? 'Showing ' + rows.length + ' of ' + matches + ' matching lines.' : 'No matching lines in the searched files.'
  rows.push(summary + ' Searched ' + files + ' tracked file(s), ' + bytes + ' bytes.')
  if (skipped) rows.push('Skipped ' + skipped + ' unavailable or unsupported file(s).')
  if (limited || byteLimited) rows.push('Partial search reached the file or byte limit. Narrow the scope with --file.')
  return rows.join('\n')
}
