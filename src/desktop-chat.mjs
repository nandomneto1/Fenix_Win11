import { inspectRepository } from './inspector.mjs'
import { projectRequest } from './projects-win.mjs'
import { commandPanel } from './command-panel.mjs'
import { terminalManager } from './terminal.mjs'
import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { once } from 'node:events'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { chatWorkspace } from './chat-cli.mjs'
import { brainExecutable, desktopVault } from './desktop.mjs'
import { catalog } from './cloud-chat.mjs'
import { choosePaths, runTool, records, sendBot, botHistory, collectBot, retainedFile, buildProject } from './desktop-tools.mjs'
import { stateDir } from './store.mjs'

const frame = fileURLToPath(new URL('../desktop/fenix/FenixCLI.exe', import.meta.url))
const terminalEntry = fileURLToPath(new URL('../bin/issuework.mjs', import.meta.url))
const providers = ['demo', 'ollama', 'llamacpp', ...catalog().map(entry => entry.id)]
const vault = desktopVault

async function launch(executable, args, env = process.env) {
  const child = spawn(executable, args, { env, cwd: path.dirname(path.dirname(terminalEntry)), detached: true, stdio: 'ignore' })
  await once(child, 'spawn')
  child.unref()
}

function list() {
  return chatWorkspace.list().map(({ id, title, provider, model, parent_chat_id }) => ({ id, title, provider, model, parent: parent_chat_id }))
}

function transcript(id, before) {
  const { chat, turns, hasMore } = chatWorkspace.show(id, { limit: 100, before })
  return {
    chat: { id: chat.id, title: chat.title, provider: chat.provider, model: chat.model, effort: chat.effort },
    turns: turns.map(({ id, prompt, answer, attempts }) => ({ id, prompt, answer, attempts })),
    hasMore
  }
}

export async function desktopRequest({ command, id, text, provider, model, effort, confirm, turn, bot, options = {} }, hooks = {}) {
  switch (command) {
    case 'picker': return choosePaths(options.folder === true)
    case 'repository': return inspectRepository(text, options.file)
    case 'project': return projectRequest({ id, text, options })
    case 'list': return list()
    case 'show': return transcript(id, turn)
    case 'providers': return catalog()
    case 'tool': return runTool(text, vault)
    case 'restore': return retainedFile(id)
    case 'build': return buildProject(text, options.tests)
    case 'files':
    case 'code': return records(command)
    case 'receipts': return botHistory()
    case 'collect': return collectBot(id, text)
    case 'bot': return sendBot(bot, text)
    case 'branch': return transcript(chatWorkspace.branch(id, turn, text, chatWorkspace.show(id, { limit: 1 }).chat).id)
    case 'send': {
      if (!providers.includes(provider)) throw Error('Choose an available provider.')
      if (typeof text !== 'string' || !text.trim() || text.length > 20000)
        throw Error('Enter a message of up to 20,000 characters.')
      let chat = id ? chatWorkspace.show(id, { limit: 1 }).chat : null
      if (chat && !providers.includes(chat.provider))
        throw Error('This conversation uses an unavailable account. Start a new chat for local models.')
      if (!chat) chat = chatWorkspace.create(text.trim().replace(/\s+/gu, ' ').slice(0, 68), provider, model, effort)
      if (!confirm && (chat.provider !== provider || (provider !== 'demo' && chat.model !== model) || (effort && chat.effort !== effort)))
        chat = chatWorkspace.configure(chat.id, provider, model, effort, chat)
      try {
        const expected = { ...hooks, provider: chat.provider, revision: chat.revision, confirm,
          noHistory: options.noHistory, include: options.include, attach: options.attach, keepAttachments: options.keepAttachments,
          access: options.access, workspace: options.workspace, commands: options.commands,
          edits: options.edits, network: options.network, withoutAttachments: options.withoutAttachments }
        const input = options.retry ? undefined : text
        const review = chatWorkspace.preview(chat.id, input, expected)
        if (!confirm && (options.review || review.requiresReview || !['demo', 'llamacpp', 'ollama'].includes(provider)))
          return { ...transcript(chat.id), review }
        if (options.retry) await chatWorkspace.retry(chat.id, undefined, expected)
        else await chatWorkspace.send(chat.id, text, undefined, expected)
        return transcript(chat.id)
      } catch (error) {
        return { ...transcript(chat.id), error: String(error.message), saved: Boolean(error.saved) }
      }
    }
    case 'atlas':
    case 'brain':
      await launch(brainExecutable(), [...(process.env.FENIX_VAULT ? ['--vault', vault()] : []), ...(command === 'atlas' ? ['--atlas'] : [])])
      return true
    default: throw Error('Unsupported desktop command.')
  }
}

export async function desktopChat() {
  const profile = path.join(stateDir(), 'desktop')
  mkdirSync(profile, { recursive: true })
  const window = spawn(frame, [profile], { stdio: ['pipe', 'pipe', 'inherit'] })
  window.stdin.on('error', () => {})
  const finished = once(window, 'close')
  const requests = createInterface({ input: window.stdout })
  const prompts = new Map()
  const respond = data => {
    if (window.stdin.writable) window.stdin.write(JSON.stringify(data) + '\n')
  }
  const commands = commandPanel(respond)
  const terminals = terminalManager(respond)
  async function handle(request) {
    const key = request.request
    try {
      const result = request.command === 'local-command' ? await commands.handle(request) : request.command === 'pty' ? await terminals.handle(request) : await desktopRequest(request, {
        onEvent: event => {
          if (['activity','usage','text','summary','compaction','tool','project'].includes(event.type)) respond({ live: event, request: key })
        },
        approve: action => new Promise(resolve => {
          const ticket = crypto.randomUUID()
          const timer = setTimeout(() => prompts.get(ticket)?.(false), 120000)
          prompts.set(ticket, allowed => {
            clearTimeout(timer)
            prompts.delete(ticket)
            resolve(allowed)
          })
          respond({ ticket, action })
        })
      })
      respond({ request: key, result })
    } catch (error) {
      respond({ request: key, error: String(error.message) })
    }
  }
  for await (const line of requests) {
    let request
    try { request = JSON.parse(line) } catch { continue }
    if (request?.ticket) prompts.get(request.ticket)?.(request.allow === true)
    else if (Number.isSafeInteger(request?.request)) void handle(request)
  }
  commands.cancel()
  terminals.close()
  for (const resolve of prompts.values()) resolve(false)
  const [code] = await finished
  if (code) process.exitCode = code
}
