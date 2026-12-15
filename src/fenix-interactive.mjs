import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { commandWords, canonical } from './command-words.mjs'
import { searchVault, vaultRoot } from './fenix.mjs'
import { present } from './files.mjs'
import { Store } from './store.mjs'

const shortcuts = '/new  /chats  /resume <id>  /skills  /atlas  /search <term>  /help'
const help = `${shortcuts}
/chat                 Configure models and manage conversations
/tasks  /new-task     Open or create Issuework sessions
/exit                 Close FenixCLI`
const numberedShortcuts = ['exit','atlas','search','tasks','new-task']

export async function openBrain(root, result) {
  if (!(process.env.WAYLAND_DISPLAY || process.env.DISPLAY)) {
    throw Error('Open FenixCLI on the desktop to use AI Brain.')
  }
  const args = ['--vault', root, '--atlas']
  if (result) args.push(`--open=${result.path}`, '--line', String(result.line))
  const child = spawn(process.env.IA_BRAIN_BIN || 'ia-brain', args, { detached: true, stdio: 'ignore' })
  await once(child, 'spawn')
  child.unref()
}

export async function searchNotes(root, ask, terms) {
  const query = terms.join(' ') || await ask('Search notes or press Enter to go back.\nSearch › ')
  if (!query) return
  const { results } = searchVault(root, query, { limit: 5 })
  if (!results.length) return console.log('No notes found. Use /search with another term.')
  for (const [index, result] of results.entries()) {
    const snippet = result.snippet.replace(/\s+/gu, ' ').slice(0, 150)
    console.log(present(` ${index + 1}  ${result.path} · line ${result.line}\n    ${snippet}`))
  }
  const selection = await ask('Enter a note number to open it, or press Enter to go back.\nNote › ')
  if (!selection) return
  const result = results[numberedIndex(selection)]
  if (!result) throw Error('Choose a number from the list.')
  await openBrain(root, result)
}

function numberedIndex(selection) {
  return /^[1-9]\d*$/.test(selection) ? Number(selection) - 1 : -1
}

export async function sessions(ask, runCommand) {
  const store = new Store({ readOnly: true, allowEmpty: true, recoverJournal: true })
  let list
  try {
    list = store.list({ limit: 20 })
  } finally {
    store.close()
  }
  if (!list.length) return console.log('No sessions in this profile. Use /new-task to create one.')
  for (const [index, session] of list.entries()) {
    console.log(present(` ${index + 1}  [${session.phase}] ${session.issue}`))
  }
  const selection = await ask('Session number to resume (Enter to go back) › ')
  if (!selection) return
  const session = list[numberedIndex(selection)]
  if (!session) throw Error('Choose a number from the list.')
  await runCommand(['resume', session.id])
  if ((await ask('Enter 1 to open this session in AI Brain, or press Enter to go back › ')) === '1') {
    await runCommand(['open', session.id])
  }
}

export async function newSession(ask, runCommand) {
  const repos = ['sistema', 'issuework', 'ia-brain']
    .map(name => path.resolve('fontes', name))
    .filter(repo => existsSync(path.join(repo, '.git')))
  if (repos.length) {
    console.log('Choose the Git repository for this task.')
    for (const [index, repo] of repos.entries()) console.log(` ${index + 1}  ${path.basename(repo)}`)
  }
  const choice = await ask(repos.length ? 'Number or Git path (Enter to go back) › ' : 'Git repository path (Enter to go back) › ')
  if (!choice) return
  const selectedRepo = repos[numberedIndex(choice)]
  if (repos.length && /^[0-9]+$/.test(choice) && !selectedRepo) {
    throw Error('Choose a project number or enter the Git root path.')
  }
  const repo = selectedRepo || path.resolve(choice)
  if (repos.length && repo === process.cwd()) {
    throw Error('The SanDisk folder contains several projects. Use /new-task and select one by number.')
  }
  const issue = await ask('Task description (Enter to go back) › ')
  if (!issue) return
  if (existsSync(path.join(repo, 'README.md'))) console.log('List the files this task may use, such as README.md.')
  const files = []
  for (;;) {
    const file = await ask('Repository-relative file (Enter to finish) › ')
    if (file === null) return
    if (!file) break
    files.push(`--file=${file}`)
  }
  if (!files.length) throw Error('Choose at least one task file.')
  await runCommand(['new', repo, `--issue=${issue}`, ...files, '--defer-plan'])
  console.log('Use /tasks to resume this task or plan followed by the ID to prepare a proposal.')
}

export async function interactiveFenix(runCommand) {
  const root = vaultRoot()
  const isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY)
  const terminal = createInterface({ input: process.stdin, output: process.stdout, terminal: isTTY })
  const lines = terminal[Symbol.asyncIterator]()
  let closed = false
  let ended = false
  terminal.once('close', () => { closed = true })
  const ask = async prompt => {
    if (!isTTY) process.stdout.write(prompt)
    else if (!closed) {
      terminal.setPrompt(prompt)
      terminal.prompt()
    }
    const { value, done } = await lines.next()
    ended = done
    return done ? null : value.trim()
  }
  const actions = new Map([
    ['atlas', () => openBrain(root)],
    ['ia-brain', () => openBrain(root)],
    ['search', terms => searchNotes(root, ask, terms)],
    ['tasks', () => sessions(ask, runCommand)],
    ['new-task', () => newSession(ask, runCommand)],
    ['chat', args => runCommand(['chat', ...(args.length ? args : ['--help'])], { ask })],
    ['new', args => runCommand(['chat', 'new', ...args], { ask })],
    ['chats', () => runCommand(['chat', 'list'], { ask })],
    ['resume', args => runCommand(['chat', 'resume', ...(args.length ? args : ['--last'])], { ask })],
    ['skills', async args => {
      if (args.length) await runCommand(['skills', ...args])
      else {
        await runCommand(['skills', 'list'])
        await runCommand(['skills', '--help'])
      }
    }],
    ['help', async () => {
      console.log(help)
      await runCommand(['--help'])
    }]
  ])
  console.log(present(`Issuework · Vault ${root}\n${shortcuts}`))
  try {
    while (!ended) {
      const input = await ask('issuework › ')
      if (input === null) return
      if (!input) continue
      const previousExitCode = process.exitCode
      try {
        const words = commandWords(input)
        if (words[0] === 'issuework') words.shift()
        const [command, ...args] = words
        if (!command) continue
        const shortcut = /^[0-4]$/.test(command) ? numberedShortcuts[Number(command)] :
          canonical(command).slice(1)
        if (shortcut === 'exit') return
        const action = actions.get(shortcut)
        if (action) await action(args)
        else if (command === 'fenix') console.log(help)
        else await runCommand(words)
      } catch (error) {
        console.error(present(`Issuework · ${error.message}`))
      } finally {
        process.exitCode = previousExitCode
      }
    }
  } finally {
    terminal.close()
  }
}
