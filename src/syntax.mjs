import os from 'node:os'
import { spawnSync } from 'node:child_process'

function parse(text, mode) {
  const args = ['--no-warnings', '--check']
  args.push('--input-type=' + mode)
  args.push('-')
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(systemroot|windir|lang|lc_all)$/i.test(k)))
  const result = spawnSync(process.execPath, args, { cwd: os.tmpdir(), env, input: text, encoding: 'utf8',
    timeout: 5000, maxBuffer: 512 * 1024, windowsHide: true })
  if (result.error) throw result.error
  if (result.signal || result.status === null) throw Error('Node syntax checker did not finish')
  if (result.status === 0) return null
  return result.stderr.match(/^SyntaxError: ([^\r\n]{1,160})/m)?.[1] || 'Node rejected the syntax'
}

function fileError(file, text) {
  if (file.endsWith('.mjs')) return parse(text, 'module')
  if (file.endsWith('.cjs')) return parse(text, 'commonjs')
  // Selected .js inputs need not include package.json. Either native grammar
  // can establish that a file parses without reading unselected metadata.
  return parse(text, 'commonjs') && parse(text, 'module')
}

export function checkSyntax(changed) {
  for (const file of changed) {
    if (!/\.(?:cjs|mjs|js)$/.test(file.path)) continue
    const error = fileError(file.path, file.after)
    // A source using a build-time dialect may already be outside Node's grammar.
    if (error && fileError(file.path, file.before) === null) {
      throw Object.assign(Error('New JavaScript syntax error in ' + file.path + ': ' + error), { code: 'syntax' })
    }
  }
}
