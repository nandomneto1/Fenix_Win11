import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { stateDir } from './store.mjs'
import { boards, languages, starter } from './project-templates.mjs'

const max = 8 * 1024 * 1024
const defaults = new Map(Object.entries(languages).flatMap(([keys,value]) => keys.split(' ').map(key => [key,value])))
const hash = data => createHash('sha256').update(data).digest('hex')
const meta = '.fenix-code.json'
const root = () => path.join(stateDir(), 'code', 'projects')
function safe(name) {
  if (!name || name.length > 240 || name.split('/').length > 12 ||
      name.split('/').some(part => !/^[\p{L}\d_][\p{L}\d_ .+-]{0,95}$/u.test(part) ||
        /[ .]$|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part)) ||
      /\.(?:code-workspace|vsix|code-profile|exe|dll|lnk|url|scr)$/i.test(name))
    throw Error('Use a relative source path such as src/main.cpp.')
  return name
}
function regular(file, directory = false) {
  const stat = fs.lstatSync(file)
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1 || stat.size > max) ||
      fs.realpathSync.native(file).toLowerCase() !== file.toLowerCase()) throw Error('Unsafe project path or file size.')
  return file
}
function read(file) {
  const bytes = fs.readFileSync(regular(file))
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  if (text.includes('\0')) throw Error('Open a UTF-8 source file.')
  return text
}
function folder(id) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error('Invalid project.')
  return regular(path.join(root(), id), true)
}
function project(id) {
  const dir = folder(id)
  const info = JSON.parse(read(path.join(dir, meta)))
  if (!Array.isArray(info.files) || info.files.length > 128) throw Error('Invalid project manifest.')
  info.files.forEach(safe)
  return { ...info, id, dir }
}
function config(board) {
  if (!Object.hasOwn(boards,board)) throw Error('Choose a supported board.')
  const pico = board.startsWith('rpipico')
  const platform = pico ? 'https://github.com/maxgerhardt/platform-raspberrypi/archive/b106a2793bfc7d17ad6914f17bc8c8e2ddafb723.zip' :
    board === 'uno' ? 'atmelavr' : 'espressif32'
  const core = pico ? 'board_build.core = earlephilhower\nplatform_packages = framework-arduinopico @ https://github.com/earlephilhower/arduino-pico/releases/download/6.5.0/rp2040-6.5.0.zip\n' : ''
  return '[env:' + board + ']\nplatform = ' + platform + '\nboard = ' + board + '\nframework = arduino\n' + core + 'monitor_speed = 115200\n'
}
function tasks(entry, board, files) {
  const list = []
  function add(label, command, ...args) {
    list.push({ label, type: 'process', command, args, problemMatcher: [] })
  }
  if (board) {
    add('Build firmware', 'pio.exe', 'run')
    add('Compile tests', 'pio.exe', 'test', '--without-uploading', '--without-testing')
  } else if (entry.endsWith('.py')) {
    add('Check syntax', 'python.exe', '-m','py_compile',entry)
    add('Run Python','python.exe',entry)
    add('Run tests','python.exe','-m','unittest','discover')
  } else if (/\.[cm]?js$/.test(entry)) {
    add('Check syntax','node.exe','--check',entry)
    add('Run JavaScript','node.exe',entry)
    add('Run tests','node.exe','--test')
  } else if (/\.(c|cpp|cc|cxx)$/i.test(entry)) {
    const units = files.filter(n=>/\.(c|cpp|cc|cxx)$/i.test(n) && (n === entry || !/(^|\/)tests?(\/|_)/i.test(n)))
    const cpp = units.some(n=>!n.endsWith('.c'))
    add('Build program', cpp ? 'g++.exe' : 'gcc.exe', cpp ? '-std=c++17' : '-std=c11',
      '-Wall','-Wextra','-I.','-Iinclude',...units,'-o','.fenix-app.exe')
    add('Run program','.\\.fenix-app.exe')
    list.at(-1).dependsOn = 'Build program'
  } else if (entry.endsWith('.html')) {
    add('Open in browser','explorer.exe',entry)
  } else if (entry.endsWith('.sh')) {
    add('Check shell syntax','bash.exe','-n',entry)
    add('Run script','bash.exe',entry)
  } else if (entry.endsWith('.rs') && !files.includes('Cargo.toml')) {
    add('Build Rust','rustc.exe',entry,'-o','.fenix-app.exe')
    add('Run Rust','.\\.fenix-app.exe')
    list.at(-1).dependsOn = 'Build Rust'
  } else if (entry.endsWith('.go')) {
    add('Run Go','go.exe','run',entry)
  }
  return JSON.stringify({ version: '2.0.0', tasks: list }, null, 2)
}

export function sources(answer, firmware = false) {
  const files = new Map()
  const pattern = /^ {0,3}(\x60{3,}|~{3,})([^\n]*)\n([\s\S]*?)^ {0,3}\1[ \t]*\r?$/gm
  for (const match of answer.matchAll(pattern)) {
    const header = match[2].trim()
    const language = header.split(/\s/)[0].toLowerCase()
    const prior = answer.slice(0,match.index).trimEnd().split('\n').at(-1)?.replace(/[*\x60]/g,'').trim()
    const explicit = header.match(/(?:filename|file|path)=["']?([^"']+)/i)?.[1]?.trim() ||
      prior?.match(/^(?:#{1,6}\s+)?(?:(?:file|path):\s*)?([\w./+-]+\.[\w+-]+):?$/i)?.[1]
    let name = explicit || defaults.get(language) || 'source.txt'
    let content = match[3]
    if ((firmware || /#include\s*<Arduino.h>|\bvoid\s+(?:setup|loop)\s*\(/.test(content)) && !name.includes('/') && /\.(?:ino|c|cpp|h|hpp)$/.test(name)) name = 'src/' + name
    if (/\.cpp$/.test(name) && /void\s+(setup|loop)\s*\(/.test(content) && !content.includes('Arduino.h')) content = '#include <Arduino.h>\n\n' + content
    if (name.toLowerCase() === 'platformio.ini') name = 'platformio.ini.review'
    const ext = path.extname(name)
    const stem = name.slice(0,name.length-ext.length)
    for (let n=2; files.has(name.toLowerCase()); n++) name = stem + '-' + n + ext
    files.set(name.toLowerCase(), [safe(name),content])
  }
  return [...files.values()]
}
function create({ title, board, answer, previous, chat, turn, extra }) {
  const files = new Map()
  const old = previous && project(previous)
  if (old) {
    for (const name of old.files) files.set(name, read(path.join(old.dir,name)))
    board ||= old.board
  }
  const template = !old && !answer ? board ? starter : '~~~python\nprint("Hello, Fenix!")\n~~~' : ''
  const incoming = sources(answer || template, !!board)
  if (answer && !incoming.length) throw Error('No fenced source files in this reply.')
  for (const [name,text] of incoming) {
    if (['src/main.cpp','src/main.ino'].includes(name) && /void\s+setup\s*\(/.test(text) && /void\s+loop\s*\(/.test(text)) {
      const other = name.endsWith('.ino') ? 'src/main.cpp' : 'src/main.ino'
      if (!incoming.some(([f]) => f === other)) files.delete(other)
    }
    files.set(name,text)
  }
  if (extra) {
    if ([...files.keys()].some(n => n.toLowerCase() === extra.toLowerCase())) throw Error('File already exists.')
    files.set(safe(extra), '')
  }
  if (board && board !== old?.board) {
    if (files.has('platformio.ini')) files.set('platformio.ini.review-' + Date.now(),files.get('platformio.ini'))
    files.set('platformio.ini',config(board))
  }
  if (files.size > 128 || [...files.values()].reduce((sum,text) => sum + Buffer.byteLength(text),0) > max)
    throw Error('Each project supports 128 files and 8 MiB of source.')
  const entry = extra || incoming[0]?.[0] || old?.entry
  const info = { id: randomUUID(), title: String(title || old?.title || boards[board] || 'Python').slice(0,90),
    board, entry, files: [...files.keys()], created: Date.now(), previous, chat: chat || old?.chat, turn }
  const stage = fs.mkdtempSync(path.join(root(),'.stage-'))
  try {
    for (const [name,text] of files) {
      const file = path.join(stage,name)
      fs.mkdirSync(path.dirname(file),{ recursive: true })
      fs.writeFileSync(file,text,{ flag:'wx' })
    }
    fs.mkdirSync(path.join(stage,'.vscode'))
    fs.writeFileSync(path.join(stage,'.vscode','tasks.json'),tasks(info.files.find(f=>/^(?:src\/)?(?:main|index)\./i.test(f)) || info.files[0],board,info.files))
    fs.writeFileSync(path.join(stage,meta),JSON.stringify(info,null,2))
    fs.renameSync(stage,path.join(root(),info.id))
  } catch (error) {
    fs.rmSync(stage,{recursive:true,force:true})
    throw error
  }
  return project(info.id)
}

export async function projectRequest({ id, text, options }) {
  fs.mkdirSync(root(),{ recursive:true })
  regular(root(),true)
  if (options.action === 'list') {
    const projects = []
    for (const name of fs.readdirSync(root())) {
      if (name.startsWith('.')) continue
      try { projects.push(project(name)) } catch { /* Skip incomplete projects. */ }
    }
    return { boards, projects: projects.sort((a,b) => b.created-a.created) }
  }
  if (options.action === 'create') return create(options)
  const info = project(id)
  if (options.action === 'vscode') {
    const locations = [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA,'Programs'),process.env.ProgramFiles]
    const app = locations.filter(Boolean).map(base => path.join(base,'Microsoft VS Code','Code.exe')).find(file => fs.existsSync(file))
    if (!app) throw Error('Install Visual Studio Code for Windows to use this option.')
    const child = spawn(app,[info.dir,path.join(info.dir,info.entry)],{ detached:true,stdio:'ignore' })
    await once(child,'spawn')
    child.unref()
    return true
  }
  if (!info.files.includes(options.file)) throw Error('Choose a file in this project.')
  const file = path.join(info.dir,options.file)
  const original = read(file)
  if (options.action === 'read') return { text: original, revision: hash(original) }
  if (options.action !== 'save' || hash(original) !== options.revision) throw Error('File changed on disk. Reload before saving.')
  if (typeof text !== 'string' || text.includes('\0') || Buffer.byteLength(text) > max) throw Error('Invalid source or size.')
  const tmp = file + '.' + randomUUID()
  fs.writeFileSync(tmp,text,{flag:'wx'})
  try {
    if (read(file) !== original) throw Error('File changed on disk.')
    fs.renameSync(tmp,file)
  } finally { fs.rmSync(tmp,{force:true}) }
  return { revision: hash(text) }
}

function boardHint(prompt) {
  const hints = new Set()
  const text = prompt.toLowerCase()
  for (const id of Object.keys(boards)) {
    if (id !== 'uno' && new RegExp('(?<![\\w-])' + id + '(?![\\w-])').test(text)) hints.add(id)
  }
  for (const m of text.matchAll(/\bpico\s*(2)?\s*(w)?\b/g)) hints.add('rpipico' + (m[1] || '') + (m[2] || ''))
  if (/\besp32 dev module\b/.test(text)) hints.add('esp32dev')
  if (/\b(arduino uno|uno r3)\b/.test(text) && !/\b(r4|wifi)\b/.test(text)) hints.add('uno')
  if (hints.size === 1) return [...hints][0]
}

// A generated project is local data. Never launch, install or build on receipt.
export async function routeReply(chat, turn, prompt, answer) {
  if (!/^ {0,3}(\x60{3,}|~{3,})/m.test(answer)) return
  const files = sources(answer)
  if (!files.length || files.every(([name]) => name.startsWith('source') && name.endsWith('.txt'))) return
  if (files.length === 1 && /^(README\.md|data\.json|config\.(yaml|toml|ini)|data\.xml)$/.test(files[0][0]) &&
      !/\b(code|config|json|yaml|toml|xml|ini|markdown)\b/i.test(prompt)) return
  if (files.length === 1 && files[0][0] === 'script.sh' && !files[0][1].startsWith('#!') && !/\b(script|bash|shell|sh)\b/i.test(prompt)) return
  const {projects} = await projectRequest({options:{action:'list'}})
  const prior = projects.find(p => p.chat === chat)
  if (prior?.turn === turn) return prior.id
  const continuing = /\b(fix|update|change|modify|extend|continue|refactor|improve|add)\b/i.test(prompt) &&
    !/\b(new project|from scratch)\b/i.test(prompt)
  const board = files.some(([file])=>/\.(c|cpp|ino|cc|cxx)$/i.test(file)) ? boardHint(prompt) : undefined
  return create({ chat, turn, board, answer, title: files[0][0], previous: continuing ? prior?.id : undefined }).id
}
