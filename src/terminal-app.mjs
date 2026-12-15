import { desktopVault } from './desktop.mjs'
import { createInterface } from 'node:readline'
import { accountCommand, attemptLabel, branchOrigin, interactiveSender, chatWorkspace, cloudNotice, modelGuide, modelUsage, providerLabel, replyLabel } from './chat-cli.mjs'
import { commandWords, canonical } from './command-words.mjs'
import { newSession, openBrain, searchNotes, sessions } from './fenix-interactive.mjs'
import { vaultRoot } from './fenix.mjs'
import { terminalView } from './terminal-view.mjs'

const help = `/new [title]           Start a new conversation
/chats [term]          Find and open a conversation
/resume [ID]           Resume the latest chat or open by ID
/history               Read all turns and attempts
/branch TURN_ID [title]   Branch from a completed turn in this chat
/models                List providers, models and reasoning levels
/connect PROVIDER      Sign in with the official client
/status PROVIDER       Check availability
/model                 Show the active model
/model PROVIDER MODEL [LEVEL]   Choose a model for this chat
/skills [command]      Inspect or manage Skills
/atlas                 Open the full Vault in AI Brain
/search TERM           Find a note
/tasks                 Reopen a work session
/new-task              Start a work session
/review                Toggle outgoing context previews
/draft                 Review an unsent draft
/retry                 Retry the last pending message
/issuework COMMAND     Run an Issuework command
/help                  Show these commands
/exit                  Close FenixCLI`
const shortcuts = [...new Set(help.split('\n').map(line => line.split(' ')[0]))]

function showActive(view, chat) {
  view.status([providerLabel(chat), chat.id])
  if (branchOrigin(chat)) view.note(branchOrigin(chat))
  const notice = cloudNotice(chat.provider)
  if (notice) view.note(notice)
}

function showConversation(view, conversation, all = false) {
  const { chat, turns } = conversation
  view.section(chat.title)
  showActive(view, chat)
  if (!turns.length) return view.note('Enter a message and press Enter.')
  if (!all && turns.length > 6) view.note('Latest six turns. Use /history for the full conversation.')
  for (const turn of all ? turns : turns.slice(-6)) {
    view.note(`Turn ${turn.id}${turn.copied_from_turn_id ? ` · copied from turn ${turn.copied_from_turn_id}` : ''}`)
    view.turn('You', turn.prompt)
    if (all || turn.failed) for (const a of turn.attempts) view.note(attemptLabel(a))
    if (turn.answer) view.turn(replyLabel(turn), turn.answer)
    else view.note('Reply pending. Check /history before using /retry.')
  }
}

export async function terminalApp(runCommand) {
  const view = terminalView()
  const root = vaultRoot(desktopVault())
  process.env.FENIX_VAULT ||= root
  const isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY)
  const terminal = createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: isTTY,
    completer: line => [shortcuts.filter(command => line.startsWith('/') && command.startsWith(line)), line]
  })
  const lines = terminal[Symbol.asyncIterator]()
  let closed = false
  let ended = false
  let current = null
  terminal.once('close', () => { closed = true })
  const ask = async label => {
    if (ended) return null
    const prompt = view.prompt(label)
    if (!isTTY) process.stdout.write(prompt)
    else if (!closed) {
      terminal.setPrompt(prompt)
      terminal.prompt()
    }
    const { value, done } = await lines.next()
    ended = done
    return done ? null : value.trim()
  }
  const reopen = id => {
    const conversation = chatWorkspace.show(id, {limit:7})
    current = conversation.chat
    showConversation(view, conversation)
  }
  const create = title => {
    current = chatWorkspace.create(title || 'New chat', current?.provider, current?.model, current?.effort)
    view.section(current.title)
    showActive(view, current)
  }
  const chooseChat = async term => {
    const needle = term.normalize('NFC').toLocaleLowerCase('en-US')
    const chats = chatWorkspace.list().filter(({ id, title }) => `${id} ${title}`
      .normalize('NFC').toLocaleLowerCase('en-US').includes(needle))
    view.section('Conversations')
    if (!chats.length) return view.note(term ? 'No matching conversations.' : 'Send a message to start your first chat.')
    for (const [index, chat] of chats.entries()) view.note(`${index + 1}. ${chat.title} · ${chat.id.slice(0, 8)}`)
    const choice = await ask('Chat number or Enter to go back')
    if (!choice) return
    const chat = /^[1-9]\d*$/.test(choice) && chats[Number(choice) - 1]
    if (!chat) throw Error('Choose a chat number from the list.')
    reopen(chat.id)
  }
  const notify = message => view.note(message)
  const sender = interactiveSender(ask, notify)
  const showReply = turn => turn && view.turn(replyLabel(turn), turn.answer)
  const active = () => {
    if (!current) throw Error('Open a chat with /chats or send your first message.')
    return current.id
  }
  const oldPrompt = label => ask(label.replace(/\s*›\s*$/u, '').trimEnd())

  const commands = new Map([
    ['/new', args => create(args.join(' '))],
    ['/chats', args => chooseChat(args.join(' '))],
    ['/resume', ([id]) => {
      const selected = id || chatWorkspace.list()[0]?.id
      if (!selected) return view.note('Send a message to start your first chat.')
      reopen(selected)
    }],
    ['/history', () => {
      const latest = chatWorkspace.show(active())
      current = latest.chat
      showConversation(view, latest, true)
    }],
    ['/branch', ([at, ...title]) => {
      if (!at) throw Error('Use /branch TURN_ID [title]. Use /history to see turn IDs.')
      const branch = chatWorkspace.branch(active(), at, title.join(' '), current)
      reopen(branch.id)
    }],
    ['/models', () => view.note(modelGuide())],
    ['/connect', args => accountCommand('connect', args)],
    ['/status', async args => view.note((await accountCommand('status', args)).detail)],
    ['/model', args => {
      if (!args.length) {
        if (current) showActive(view, current)
        else view.status(['Offline demo'])
        return view.note(modelUsage)
      }
      if (args.length > 3) throw Error(modelUsage)
      current = current ? chatWorkspace.configure(current.id, args[0], args[1], args[2], current) :
        chatWorkspace.create('New chat', ...args)
      showActive(view, current)
    }],
    ['/skills', async args => {
      view.section('Skills')
      await runCommand(['skills', ...(args.length ? args : ['list'])])
      if (!args.length) view.note('/skills --help shows how to install, inspect and configure Skills.')
    }],
    ['/atlas', () => openBrain(root)],
    ['/search', args => searchNotes(root, oldPrompt, args)],
    ['/tasks', () => sessions(oldPrompt, runCommand)],
    ['/new-task', () => newSession(oldPrompt, runCommand)],
    ['/review', () => sender.toggle()],
    ['/draft', async () => { active(); showReply(await sender.send(current,undefined,{draft:true})) }],
    ['/retry', async () => { active(); showReply(await sender.send(current)) }],
    ['/issuework', args => runCommand(args.length ? args : ['--help'], { ask: oldPrompt })],
    ['/help', () => view.note(help)]
  ])
  view.header()
  view.status(['New conversation', 'Offline demo'])
  view.note('Write a message. Use /models, /chats, /skills or /help.')
  try {
    let input
    while ((input = await ask('Message')) !== null) {
      if (!input) continue
      const previousExitCode = process.exitCode
      try {
        if (!input.startsWith('/')) {
          if (!current) create()
          view.turn('You', input)
          showReply(await sender.send(current, input))
          continue
        }
        const [name, ...args] = commandWords(input)
        const command = canonical(name)
        if (command === '/exit') break
        const action = commands.get(command)
        if (!action) throw Error('Unknown command. See /help.')
        if (command === '/issuework' && ['app', 'fenix'].includes(args[0])) {
          throw Error('Use /help for commands available in this window.')
        }
        await action(args)
      } catch (error) {
        view.note(error.message)
      } finally {
        process.exitCode = previousExitCode
      }
    }
  } finally {
    terminal.close()
  }
}
