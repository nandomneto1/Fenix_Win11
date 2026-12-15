import path from 'node:path'
import { git, gitRoot, present, readText } from './files.mjs'

const maxPaths = 20_000
const maxChoices = 10
const maxProbes = 64
const stopWords = new Set('the this that when with from should would could does true false file files fix bug and for not are our has'.split(' '))

function words(text) {
  return text.replace(/([\p{Ll}\d])(\p{Lu})/gu, '$1 $2').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
}

function usable(root, candidates) {
  const names = []
  for (const { name } of candidates.slice(0, maxProbes)) {
    try { readText(root, name) } catch { continue }
    names.push(name)
    if (names.length === maxChoices) break
  }
  return names
}

function suggestions(root, issue) {
  let result
  try {
    result = git(['--no-optional-locks', '-c', 'core.fsmonitor=false', 'ls-files', '--cached', '--deduplicate', '-z'], root)
  } catch (error) {
    if (error.code === 'ENOBUFS') throw Error('The tracked-file list exceeds the inspection limit. Select a known path with --file.')
    throw error
  }
  if (result.status !== 0) throw Error('Could not list tracked files')

  const entries = result.stdout.split('\0', maxPaths + 1)
  const limited = entries.length > maxPaths && entries[maxPaths] !== ''
  const terms = new Set(words(issue).filter(word => word.length >= 2 && !stopWords.has(word)))
  const ranked = []
  for (const name of entries.slice(0, maxPaths)) {
    if (!name || name.length > 400) continue
    const tokens = new Set(words(path.posix.basename(name)))
    const score = [...tokens].filter(word => terms.has(word)).length
    ranked.push({ name, score })
  }
  ranked.sort((a, b) => b.score - a.score)

  // Validate a bounded number of candidates locally. Only filenames affect ranking.
  const matches = usable(root, ranked.filter(candidate => candidate.score > 0))
  const choices = matches.length ? matches : usable(root, ranked.filter(candidate => !candidate.score))
  const lines = [matches.length ? 'Tracked filenames matching the issue:' : 'No usable filename match. Other tracked files:']
  lines.push(...choices.map(name => '  ' + present(name)))
  if (!choices.length) lines.push('  No supported files found in the sampled paths.')
  if (limited) lines.push('Scanned the first ' + maxPaths + ' tracked paths.')
  lines.push('Read a file with issuework inspect <repo> --file <path>.')
  return lines.join('\n')
}

function source(root, name) {
  const text = readText(root, name)
  const lines = text.split(/\r?\n/u)
  if (lines.at(-1) === '') lines.pop()
  const output = [present(name)]
  let remaining = 8000
  for (let index = 0; index < lines.length; index++) {
    if (remaining <= 0 || index >= 120) {
      output.push('… ' + (lines.length - index) + ' more lines')
      break
    }
    const width = Math.min(remaining, 400)
    const safe = present(lines[index].slice(0, width))
    const shortened = lines[index].length > width || safe.length > width
    output.push(String(index + 1).padStart(4) + ' | ' + safe.slice(0, width) + (shortened ? ' …' : ''))
    remaining -= Math.min(safe.length, width)
  }
  if (!lines.length) output.push('  (empty file)')
  return output.join('\n')
}

export function inspect(repo, { issue, file }) {
  if ((issue === undefined) === (file === undefined)) throw Error('Choose --issue for filenames or --file for numbered source')
  const root = gitRoot(repo)
  if (issue !== undefined) {
    if (!issue.trim() || issue.length > 4000) throw Error('Provide an issue description of 1 to 4,000 characters')
    return suggestions(root, issue)
  }
  if (file.length > 8) throw Error('Inspect up to eight named files at once')
  return [...new Set(file)].map(name => source(root, name)).join('\n\n')
}
