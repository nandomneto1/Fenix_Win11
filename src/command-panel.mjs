import { spawn } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { stateDir } from './store.mjs'

const clean = value => value.replace(/\x1b\[[0-9;?]*[a-z]/gi, '')
  .replace(/^.*(?:authorization|cookie|password|passwd|passphrase|api[_-]?key|token|secret|bearer |github_pat_|gh[pousr]_|sk-|:\/\/[^/\s]+@|private key).*$/gim, '[redacted]')
  .replace(/-----BEGIN[\s\S]*?-----END[^\n]*/g, '[redacted]')

function history(id, row) {
  if (!id) return []
  const db = new DatabaseSync(path.join(stateDir(), 'commands.sqlite'), { timeout: 5000 })
  try {
    db.exec('CREATE TABLE IF NOT EXISTS commands(chat TEXT, entry TEXT)')
    if (row) {
      db.prepare('INSERT INTO commands VALUES(?,?)').run(id, JSON.stringify(row))
      db.prepare('DELETE FROM commands WHERE chat=? AND rowid NOT IN (SELECT rowid FROM commands WHERE chat=? ORDER BY rowid DESC LIMIT 40)').run(id,id)
    }
    return db.prepare('SELECT entry FROM commands WHERE chat=? ORDER BY rowid DESC LIMIT 40').all(id).map(r => JSON.parse(r.entry))
  } finally { db.close() }
}

export function commandPanel(emit) {
  let job
  const system = path.join(process.env.SystemRoot, 'System32')
  function cancel() {
    if (!job?.pid || job.exitCode !== null) return
    const killer = spawn(path.join(system, 'taskkill.exe'), ['/pid', String(job.pid), '/t', '/f'], { windowsHide: true })
    const child = job
    killer.on('error', () => child.kill())
    killer.on('exit', code => { if (code) child.kill() })
  }
  async function handle({ id, text, options, request }) {
    if (options.action === 'history') return history(id)
    if (options.action === 'stop') { cancel(); return true }
    if (job) throw Error('A command is already running.')
    if (!text?.trim() || text.length > 8192) throw Error('Enter a command up to 8192 characters.')
    const cwd = options.cwd || process.cwd()
    if (!path.isAbsolute(cwd)) throw Error('Use an absolute working folder.')
    const script = '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);' + text
    const args = ['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')]
    const child = job = spawn(path.join(system, 'WindowsPowerShell/v1.0/powershell.exe'), args,
      { cwd, windowsHide: true, stdio: ['ignore','pipe','pipe'] })
    let output = ''
    function append(chunk) {
      if (output.length >= 65536) return
      let part = chunk.slice(0, 65536-output.length)
      if (part.length < chunk.length) part += '\n[Output truncated]'
      output += part
      emit({ commandOutput: part, request })
    }
    child.stdout.setEncoding('utf8').on('data', append)
    child.stderr.setEncoding('utf8').on('data', append)
    try {
      const code = await new Promise((resolve,reject) => {
        child.once('error', reject)
        child.once('close', resolve)
      })
      const row = { input: text, output, cwd, time: new Date().toISOString(), status: 'Exit ' + code }
      if (options.save && id && !/PRIVATE KEY/i.test(text + output))
        history(id, { ...row, input: clean(text), output: clean(output), cwd: clean(cwd) })
      return row
    } finally { job = null }
  }
  return { handle, cancel }
}
