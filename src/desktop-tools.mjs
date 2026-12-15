import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID, randomBytes } from 'node:crypto'
import path from 'node:path'
import { stateDir } from './store.mjs'
import { commandWords } from './command-words.mjs'

const cli = fileURLToPath(new URL('../bin/issuework.mjs', import.meta.url))
function execute(file, args, options, stdin) {
  const operation = promisify(execFile)(file, args, options)
  operation.child.stdin.on('error', () => {})
  operation.child.stdin.end(stdin)
  return operation
}
const tools = new Set(['skills','plugins','list','new','inspect','resume','plan','redirect',
  'approve','deny','check','test','revision-demo','revise','undo','recover','trace','history',
  'permissions','automation','projects','open','vault','cite','citations','review','sources','mcp',
  'lessons','evidence','github','doctor','chat','--help','--version'])

export async function runTool(input, vault) {
  const args = commandWords(input)
  if (args[0] === 'issuework') args.shift()
  let stdin
  if (args[0] === 'redirect' && args.length === 3 && !args[2].startsWith('--')) {
    stdin = args.pop()
    args.push('--issue-stdin')
  }
  if (!tools.has(args[0])) throw Error('Choose an Issuework command. Use --help for the list.')
  if (args[0] === 'chat' && !['list','show','providers','status','--help'].includes(args[1]))
    throw Error('Use the chat controls or the interactive terminal for this action.')
  if (args[0] === 'automation' && args[1] === 'worker') throw Error('Use automation start or the interactive terminal.')
  try {
    const { stdout, stderr } = await execute(process.execPath, [cli, ...args], {
      env: { ...process.env, ...(['vault','cite','doctor'].includes(args[0]) ? { FENIX_VAULT: typeof vault === 'function' ? vault() : vault } : {}) }, windowsHide: true, timeout: 180000, maxBuffer: 4 * 1024 * 1024
    }, stdin)
    return stdout || stderr || 'Done.'
  } catch (error) {
    throw Error(error.stderr || error.stdout || 'The command failed or timed out.')
  }
}

export function records(kind) {
  const file = path.join(stateDir(), 'chats.sqlite')
  if (!existsSync(file)) return []
  const db = new DatabaseSync(file, { readOnly: true, timeout: 5000 })
  try {
    if (kind === 'files') {
      return db.prepare(`
        SELECT c.id, c.title, a.created, json_extract(f.value, '$.name') AS name,
               json_extract(f.value, '$.sha256') AS sha256
        FROM attempts a JOIN turns t ON t.id=a.turn_id JOIN chats c ON c.id=t.chat_id,
             json_each(a.details, '$.attachments') f
        ORDER BY a.created DESC LIMIT 500
      `).all()
    }
    const rows = db.prepare("SELECT c.id,c.title,t.id AS turn,t.answer FROM turns t JOIN chats c ON t.chat_id=c.id WHERE instr(t.answer, '~~~') OR instr(t.answer, char(96,96,96)) ORDER BY t.id DESC LIMIT 100").all()
    const snippets = []
    for (const row of rows) {
      for (const match of row.answer.matchAll(/(\x60{3}|~~~)([^\n]*)\n([\s\S]*?)\n\1/g))
        snippets.push({ id: row.id, turn: row.turn, title: row.title, language: match[2], code: match[3] })
    }
    return snippets
  } finally { db.close() }
}

export async function sendBot(bot, prompt) {
  if (!/^[a-z0-9][a-z0-9_ -]{0,63}$/i.test(bot) || !prompt?.trim() || Buffer.byteLength(prompt) > 64000)
    throw Error('Choose a bot name and enter a message of up to 64 KB.')
  const prefix = 'FENIX_BOT_' + bot.toUpperCase().replace(/[ -]/g, '_')
  const url = process.env[prefix + '_URL']
  const token = process.env[prefix + '_TOKEN']
  if (!url || !token) throw Error('Set ' + prefix + '_URL and ' + prefix + '_TOKEN for this routine before starting FenixCLI.')
  const target = new URL(url)
  if (target.protocol !== 'https:' || target.port || target.username || target.password || target.hash ||
      target.pathname === '/' || !/(^|\.)(grok\.com|x\.ai|cursor\.com|cursor\.sh)$/.test(target.hostname))
    throw Error('Choose an official HTTPS routine URL.')
  const request_id = randomUUID().replaceAll('-', '')
  const mailbox = process.env[prefix + '_MAILBOX']
  const ticket = mailbox ? randomBytes(32).toString('base64url') : undefined
  const channel = ticket ? createHash('sha256').update(ticket).digest('hex') : null
  receipts("INSERT INTO receipts VALUES (?, ?, 'unconfirmed', ?, ?, NULL)", request_id, bot, channel, mailbox ? mailboxRoute(mailbox) : null)
  const response = await fetch(target, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ bot, prompt, request_id, ticket }) })
  if (!response.ok) throw Error('Routine returned HTTP ' + response.status)
  receipts("UPDATE receipts SET status='accepted' WHERE request_id=? AND status='unconfirmed'", request_id)
  return 'Accepted by ' + bot + ' · ' + request_id
}

export function retainedFile(hash) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw Error('Invalid attachment ID.')
  const db = new DatabaseSync(path.join(stateDir(), 'chats.sqlite'), { readOnly: true })
  try {
    const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='attachment_files'").get()
    const bytes = row && db.prepare('SELECT content FROM attachment_files WHERE sha256=?').get(hash)?.content
    if (!bytes) throw Error('No local copy was kept for this file.')
    if (createHash('sha256').update(bytes).digest('hex') !== hash) throw Error('File integrity check failed.')
    return Buffer.from(bytes).toString('base64')
  } finally { db.close() }
}

export async function buildProject(folder, tests) {
  if (!path.isAbsolute(folder) || !existsSync(path.join(folder, 'platformio.ini')))
    throw Error('Choose an absolute project folder containing platformio.ini.')
  const executable = [...(process.env.PATH || '').split(path.delimiter),
    path.join(process.env.USERPROFILE || '', '.platformio','penv','Scripts')]
    .filter(dir => path.isAbsolute(dir)).map(dir => path.join(dir, 'pio.exe')).find(file => existsSync(file))
  if (!executable) throw Error('Install PlatformIO Core and add pio.exe to PATH.')
  try {
    const { stdout, stderr } = await execute(executable, tests ? ['test', '--without-uploading', '--without-testing'] : ['run'],
      { cwd: folder, windowsHide: true, timeout: 600000, maxBuffer: 8 * 1024 * 1024 })
    return stdout + stderr
  } catch (error) { throw Error(error.stdout + error.stderr || 'Build failed or timed out.') }
}

function receipts(query, ...values) {
  const db = new DatabaseSync(path.join(stateDir(), 'bot.sqlite'), { timeout: 5000 })
  try {
    db.exec('CREATE TABLE IF NOT EXISTS receipts (request_id TEXT PRIMARY KEY, bot TEXT, status TEXT, channel TEXT, route TEXT, answer TEXT)')
    return db.prepare(query).all(...values)
  } finally { db.close() }
}

export function botHistory() {
  return receipts('SELECT request_id, bot, status, answer FROM receipts ORDER BY rowid DESC LIMIT 100')
}

function mailboxRoute(url) {
  const target = new URL(url)
  if (target.protocol !== 'https:' || target.port || target.username || target.password || target.hash || target.pathname === '/')
    throw Error('Use an HTTPS mailbox address with a path.')
  return createHash('sha256').update(target.href).digest('hex')
}

export async function collectBot(id, pasted) {
  const item = receipts('SELECT * FROM receipts WHERE request_id=?', id)[0]
  if (!item || item.status === 'answered') throw Error('Choose an unanswered request.')
  const { bot, channel, request_id } = item
  let reply
  if (pasted?.trim()) {
    try { reply = JSON.parse(pasted) } catch { throw Error('Paste a complete JSON reply.') }
  } else {
    const prefix = 'FENIX_BOT_' + bot.toUpperCase().replace(/[ -]/g, '_')
    const url = process.env[prefix + '_MAILBOX']
    const reader = process.env[prefix + '_READER']
    if (!url || !reader || !channel || mailboxRoute(url) !== item.route)
      throw Error('Configure the original mailbox and reader or paste a reply.')
    const response = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { Authorization: 'Bearer ' + reader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call',
        params: { name: 'read_grok_reply', arguments: { bot, channel, request_id } } }) })
    if (!response.ok) throw Error('Mailbox returned HTTP ' + response.status)
    const rpc = await response.json()
    if (rpc.id !== id || rpc.jsonrpc !== '2.0' || rpc.result?.isError) throw Error('Invalid mailbox response.')
    reply = JSON.parse(rpc.result.content[0].text)
    if (reply.status === 'pending') return 'Waiting for a reply.'
    if (reply.status !== 'answered') throw Error('Unexpected mailbox status.')
  }
  if (reply?.bot !== bot || reply.request_id !== id || typeof reply.answer !== 'string' ||
      !reply.answer.trim() || reply.answer.includes('\0') || Buffer.byteLength(reply.answer) > 48000)
    throw Error('The reply needs the matching bot, request_id and a nonempty answer up to 48 KB.')
  const saved = receipts("UPDATE receipts SET status='answered', answer=? WHERE request_id=? AND status!='answered' RETURNING answer", reply.answer, id)
  if (!saved.length) throw Error('This request already has an answer.')
  return saved[0].answer
}

// The picker runs a constant script. No user-supplied path is interpolated.
export async function choosePaths(folder) {
  const script = [
    '$ErrorActionPreference="Stop"',
    '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)',
    'Add-Type -AssemblyName System.Windows.Forms',
    folder ? '$d=New-Object Windows.Forms.FolderBrowserDialog' :
      '$d=New-Object Windows.Forms.OpenFileDialog; $d.Multiselect=$true',
    'try { if ($d.ShowDialog() -eq "OK") {',
    folder ? 'ConvertTo-Json -Compress -InputObject @($d.SelectedPath)' :
      'ConvertTo-Json -Compress -InputObject @($d.FileNames)',
    '} } finally { $d.Dispose() }'
  ].join('\n')
  const exe = path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe')
  const {stdout} = await execute(exe, ['-NoProfile','-STA','-Command',script],{windowsHide:true})
  return stdout.trim() ? JSON.parse(stdout) : []
}
