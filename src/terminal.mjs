import { catalog } from './cloud-chat.mjs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { statSync } from 'node:fs'

const bridge = fileURLToPath(new URL('../desktop/fenix/FenixConsole.exe', import.meta.url))
const entry = fileURLToPath(new URL('../bin/issuework.mjs', import.meta.url))
const size = (n, fallback) => Number.isInteger(n) && n > 1 && n <= 1000 ? n : fallback

export function terminalManager(emit) {
  const sessions = new Map()
  function stop(id) {
    const child = sessions.get(id)
    sessions.delete(id)
    if (child) {
      child.stdin.end()
      const timer = setTimeout(() => child.kill(), 2000)
      timer.unref()
      child.once('close', () => clearTimeout(timer))
    }
  }
  async function handle({ id, text, options = {} }) {
    if (!['powershell', 'cmd', 'issuework', 'account'].includes(id)) throw Error('Unknown terminal.')
    const cols = size(options.cols, 90)
    const rows = size(options.rows, 24)
    if (options.action === 'stop') { stop(id); return true }
    if (options.action === 'start') {
      const cwd = options.cwd || path.resolve(path.dirname(entry), '..')
      if (!path.isAbsolute(cwd) || !statSync(cwd).isDirectory()) throw Error('Choose a local working folder.')
      const system = path.join(process.env.SystemRoot, 'System32')
      const exe = ['issuework','account'].includes(id) ? process.execPath : path.join(system,
        id === 'cmd' ? 'cmd.exe' : 'WindowsPowerShell/v1.0/powershell.exe')
      if (id === 'account' && !catalog().some(service => service.id === options.provider))
        throw Error('Choose a supported account.')
      const args = id === 'account' ? '"' + entry + '" chat connect ' + options.provider : id === 'issuework' ? '"' + entry + '" app' : id === 'cmd' ? '/d' : '-NoLogo -NoProfile'
      stop(id)
      const child = spawn(bridge, [String(cols), String(rows), exe, '"' + exe + '" ' + args], { cwd, windowsHide: true })
      sessions.set(id, child)
      child.stdin.on('error', () => {})
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', data => {
        if (sessions.get(id) === child) emit({ terminal: id, data })
      })
      child.once('close', code => {
        if (sessions.get(id) !== child) return
        sessions.delete(id)
        emit({ terminal: id, ended: true, data: '\r\n[Terminal closed · ' + code + ']\r\n' })
      })
      await once(child, 'spawn')
      return cwd
    }
    const child = sessions.get(id)
    if (!child) throw Error('Start a terminal first.')
    let data
    if (options.action === 'resize') {
      data = Buffer.alloc(5)
      data.write('s')
      data.writeInt16LE(cols, 1)
      data.writeInt16LE(rows, 3)
    } else {
      if (typeof text !== 'string' || Buffer.byteLength(text) > 1000000) throw Error('Input is too large.')
      data = Buffer.from('i' + text)
    }
    const header = Buffer.alloc(4)
    header.writeUInt32LE(data.length)
    child.stdin.write(Buffer.concat([header, data]))
    return true
  }
  return { handle, close() { for (const id of sessions.keys()) stop(id) } }
}
