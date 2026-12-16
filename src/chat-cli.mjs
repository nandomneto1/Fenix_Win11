import { createInterface } from 'node:readline'
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { commandWords, canonical } from './command-words.mjs'
import { present } from './files.mjs'
import { converseLocally } from './providers.mjs'
import * as cloudTransport from './cloud-chat.mjs'
import { approvalBroker, collectEvents } from './chat-events.mjs'
import { localMessages } from './chat-input.mjs'
import * as state from './chat-state.mjs'

const { catalog, validateCloud, converseCloud, connectCloud, cloudStatus, cloudPrompt } = cloudTransport

const help = `Issuework conversations

  chat providers [--json]
  chat connect PROVIDER
  chat status PROVIDER [--json]
  chat new [title] [--provider PROVIDER] [--model MODEL] [--effort LEVEL] [--no-open] [--json]
  chat list [--json]
  chat show ID [--json] [--limit 50] [--before TURN_ID]
  chat resume ID | chat resume --last
  chat branch ID --at TURN_ID [--title TITLE] [--expect-revision N] [--no-open] [--json]
  chat configure ID --provider PROVIDER [--model MODEL] [--effort LEVEL] [--expect-revision N] [--json]
  chat preview ID (--stdin | --retry) [--json]
  chat send ID --stdin [--confirm TOKEN] [--json]
  chat retry ID [--confirm TOKEN] [--json]

On preview, send and retry, repeat --attach PATH to include documents or photos.
Review the manifest and repeat the same options with --confirm TOKEN. Select
the same files for a retry or explicitly review --without-attachments.
Files are shared for one request. PDF attachments send extracted text only.
Use --keep-attachments on send or retry to keep a local copy in the Files view.
Use --access none (default), or --access ask|auto|full|custom --workspace DIR.
Custom accepts --commands, --edits and --network (ask or deny, default deny).
Full access can change files and run commands with your account privileges.
Use --events on send/retry for JSON Lines progress followed by a receipt.
With --approval-dir DIR (private, mode 0700), respond to each approval event
by atomically writing allow or deny to DIR/ID. Unanswered actions are denied.

For cloud requests, inspect chat preview and repeat the same input and options
with --confirm TOKEN. Send text on stdin to keep it out of process arguments.
Legacy positional messages remain available for non-sensitive input.
Use --expect-revision N to reject stale views. --expect-provider alone cannot
verify a model or reasoning level. Supply --request-id UUID to detect replays.
Use --no-history to exclude all earlier pairs, or repeat --include TURN_ID to
keep selected pairs. Exclusions persist in this chat once the request is saved.
Existing excerpts in selected messages remain visible to the recipient.

Branch from a completed turn to continue independently. Copied messages retain
the source context exclusions. The branch does not send anything to a provider.

In a chat, /history shows the turn IDs and /branch TURN_ID [title] opens a
branch. /review toggles previews for every
request, /draft retries an unsent draft, /retry retries a saved request and
/back closes the chat. Use /models, /connect PROVIDER and /model PROVIDER
MODEL [LEVEL]. Gemini defaults to medium. Other providers use their defaults.
Active Skills apply to local chat only. Check your local server for installed models.
The offline demo works without a model.`

function configureProvider(provider, model, effort = 'default') {
  if (state.remote(provider)) return validateCloud(provider, model, effort)
  if (effort !== 'default') throw Error('Reasoning levels apply only to cloud providers.')
  if (provider === 'demo') {
    if (model) throw Error('The demo needs no model.')
    return { provider, model: null, effort }
  }
  if (!/^[a-z0-9][a-z0-9_.:/-]{0,126}$/i.test(model ?? '') || model.includes('://'))
    throw Error('Supply the local model with --model. Check the local model server.')
  if (provider === 'ollama' && /cloud/i.test(model)) throw Error('Choose a local Ollama model.')
  return { provider, model, effort }
}
const transport = {
  validate: configureProvider,
  prompt: cloudPrompt,
  validateAccess: cloudTransport.validateAccess,
  supportsCloudAttachment: cloudTransport.supportsCloudAttachment
}
const createChat = (title, provider = 'demo', model, effort) =>
  state.create(title, configureProvider(provider, model, effort))
const setProvider = (id, provider, model, effort, expected) =>
  state.configure(id, configureProvider(provider, model, effort), expected)

export function providerLabel(chat) {
  if (chat.provider === 'demo') return 'Offline demo'
  return (
    chat.provider +
    ' · ' +
    chat.model +
    (state.remote(chat.provider) ? ' · reasoning ' + (chat.effort || 'default') : '')
  )
}
export const replyLabel = (turn) => (turn.provider === 'demo' ? 'Demo' : providerLabel(turn))
export function cloudNotice(provider) {
  return state.remote(provider)
    ? 'Cloud chat sends recent history, which may include other profiles. Local Skills are excluded. Use /review to inspect each request.'
    : ''
}
const chatLabel = (chat) => present(chat.id + '  ' + chat.title + '  ·  ' + providerLabel(chat))
export const branchOrigin = (chat) =>
  chat.parent_chat_id && `Branched from ${chat.parent_chat_id} at turn ${chat.parent_turn_id}.`
export function attemptLabel(a) {
  return (
    'Attempt ' +
    a.id +
    ' · ' +
    a.created +
    ' · ' +
    providerLabel(a) +
    ' · ' +
    a.status +
    (a.late_answer ? '\nLate reply (excluded from history context)\n' + a.late_answer : '')
  )
}

function showTranscript({ chat, turns, hasMore }) {
  console.log(chatLabel(chat))
  if (branchOrigin(chat)) console.log(branchOrigin(chat))
  if (!turns.length) return console.log('No messages yet.')
  if (hasMore) console.log('Use /history to see earlier messages.')
  for (const turn of turns) {
    console.log(
      `\nTurn ${turn.id}${turn.copied_from_turn_id ? ` · copied from turn ${turn.copied_from_turn_id}` : ''}`
    )
    console.log(present('\nYou › ' + turn.prompt))
    for (const a of turn.attempts) console.log(present(attemptLabel(a)))
    if (turn.answer) console.log(present(replyLabel(turn) + ' › ' + turn.answer))
    else console.log('Message saved. Check the previous attempt before using /retry.')
  }
}

function preview(id, input, opts = {}) {
  return state.preview(id, input, opts, transport)
}

async function exchange(id, input, notify, expected = {}) {
  const opts = typeof expected === 'string' ? { provider: expected } : expected
  const review = preview(id, input, opts)
  const cloud = state.remote(review.chat.provider)
  if ((cloud || review.requiresReview) && !opts.confirm)
    throw Error('Review chat preview and supply --confirm TOKEN before sending.')
  if (opts.provider && opts.revision === undefined && !opts.confirm && review.chat.provider !== 'demo')
    throw Error(
      'Also supply --expect-revision or a preview token to verify the selected model and reasoning.'
    )
  if (opts.confirm !== undefined && opts.confirm !== review.token)
    throw Error('The selection or context changed. Review the request again.')
  if (cloud) {
    // Reject a blocked USB workspace before reserving a turn or consuming
    // its approval. The real launch repeats every check inside the boundary.
    const status = await cloudStatus(review.chat.provider, review.access)
    if (!status.available || status.authenticated === false) throw Error(status.detail)
  }
  const approvals = new AbortController()
  const ask = opts.approve ?? approvalBroker(opts.approvalDir, opts.onEvent, 120000, approvals.signal)
  // Status can take seconds. Rebuild under the lock and send only that snapshot.
  const reservation = state.reserve(id, input, { ...opts, confirm: review.token }, transport)
  const { chat, messages, skills, requestId, turnId, details, images, access } = reservation
  const onEvent = collectEvents(details, opts.onEvent)
  const approve = async (request) => {
    // If the volume disappeared or another attempt owns the turn, a stale
    // dialog must never authorize a new local action.
    let allowed = false
    try { allowed = await ask(request) && !approvals.signal.aborted && state.heartbeat(reservation) } catch {}
    onEvent({ type: 'activity', text: request.tool + (allowed ? ' · approved once' : ' · denied') })
    return allowed
  }
  const timer = setInterval(() => {
    try { state.heartbeat(reservation) } catch {
      onEvent({ type: 'activity', text: 'Could not save progress. Check storage before retrying.' })
    }
  }, 30000)
  timer.unref()
  let answer
  try {
    opts.onEvent?.({ type: 'reserved', id: turnId, requestId })
    if (chat.provider === 'demo') {
      answer =
        'Offline demo. Your message was saved. Choose an AI in FenixCLI or use /models in the terminal.'
    } else {
      notify?.('Waiting for ' + providerLabel(chat) + '…')
      if (skills.length) notify?.('Local Skills · ' + skills.join(', '))
      onEvent({ type: 'activity', text: 'Requesting a reply from ' + providerLabel(chat) })
      const live = opts.onEvent || access.mode !== 'none' || images.length
      answer = cloud
        ? await converseCloud(chat, messages, live ? { access, attachments: images, onEvent, approve } : undefined)
        : await converseLocally(chat.provider, chat.model, localMessages(chat.provider, messages, images), {
            onEvent, stream: Boolean(opts.onEvent)
          })
      if (typeof answer !== 'string' || !answer.trim()) throw Error('The provider returned no text.')
    }
  } catch (error) {
    const revision = state.complete(reservation, undefined, error.uncertain ? 'unknown' : 'failed')
    throw Object.assign(
      Error('Message saved. ' + error.message + ' Review the attempt before using /retry.'),
      { saved: true, revision }
    )
  } finally {
    approvals.abort()
    clearInterval(timer)
  }
  const revision = state.complete(reservation, answer)
  // Store complete source files locally, without running generated code.
  const importer = process.env.FENIX_CODE_IMPORTER
  if (chat.provider !== 'demo' && !importer && process.env.FENIX_CODE_AUTO !== '0') {
    try {
      const { routeReply } = await import('./projects-win.mjs')
      const projectId = await routeReply(chat.id, turnId, reservation.originalPrompt, answer)
      if (projectId) opts.onEvent?.({ type:'project', projectId })
    } catch { notify?.('Code could not import this reply. The chat is saved.') }
  }
  if (chat.provider !== 'demo' && !process.env.FENIX_GTK_DELIVERY && importer && existsSync(importer)) {
    const saved = spawnSync('python', ['-IB', importer], {
      input: JSON.stringify({ chat: chat.id, prompt: reservation.originalPrompt, answer }),
      encoding: 'utf8', timeout: 15000
    })
    if (saved.status !== 0) console.error('Code could not import this reply. The chat is saved.')
    else if (saved.stdout) console.error(saved.stdout.trim())
  }
  return {
    id: turnId,
    requestId,
    answer,
    provider: chat.provider,
    model: chat.model,
    effort: chat.effort,
    revision
  }
}

export const chatWorkspace = {
  list: state.listChats,
  show: state.transcript,
  create: createChat,
  branch: state.branch,
  preview,
  send(id, text, notify, expected) {
    if (typeof text !== 'string') throw Error('Enter a message.')
    return exchange(id, text, notify, expected)
  },
  retry: (id, notify, expected) => exchange(id, undefined, notify, expected),
  configure: setProvider
}

export const modelUsage = 'Use /model PROVIDER MODEL [LEVEL] or /model demo. See /models.'
export function modelGuide() {
  const lines = [modelUsage, 'Local · llamacpp or ollama']
  for (const service of catalog()) {
    lines.push(service.label + ' · /connect ' + service.id)
    for (const model of service.models)
      lines.push('  /model ' + service.id + ' ' + model.id + ' · ' + model.levels.join(', '))
  }
  lines.push('Without a level, Gemini uses medium. Other providers use the service default.')
  lines.push('Persistent: /model codex gpt-6.3-astra persistent (up to 24 hours per task). Keep FenixCLI open. Account limits apply.')
  lines.push('These are configured choices. Model and reasoning access depends on your account.')
  return lines.join('\n')
}

export async function accountCommand(command, args) {
  const [provider] = args
  if (args.length !== 1 || !catalog().some((p) => p.id === provider))
    throw Error(
      'Choose a provider for ' +
        command +
        ' · ' +
        catalog()
          .map((p) => p.id)
          .join(', ') +
        '.'
    )
  if (command === 'status') return cloudStatus(provider)
  const input = process.stdin
  if (!input.isTTY || !input.isRaw) return connectCloud(provider)
  input.pause()
  input.setRawMode(false)
  try {
    return await connectCloud(provider)
  } finally {
    input.setRawMode(true)
    input.resume()
  }
}

function announce(chat) {
  console.log(chatLabel(chat))
  if (branchOrigin(chat)) console.log(branchOrigin(chat))
  if (state.remote(chat.provider)) console.log(cloudNotice(chat.provider))
}
function describe(review) {
  const list = review.sources.map((s) => s.id + ' (' + providerLabel(s) + ')').join(', ') || 'none'
  return [
    chatLabel(review.chat),
    'Access · ' + JSON.stringify(review.access),
    ...review.attachments.map((a) => 'Attachment · ' + a.name + ' · ' + a.mime + ' · ' + a.size + ' bytes · SHA-256 ' + a.sha256),
    ...review.droppedAttachments.map((a) => 'Removed from retry · ' + a.name),
    'Included turns · ' + list,
    'Omitted pairs · ' + review.omitted,
    'Outgoing prompt',
    review.payload || 'No external request'
  ].join('\n')
}

// Both terminal surfaces share the same confirmation and draft handling.
// A failed preflight retains text in memory. A recorded attempt uses /retry.
export function interactiveSender(ask, notify) {
  const drafts = new Map()
  let always = false
  return {
    toggle() {
      always = !always
      notify(
        always
          ? 'Review every request.'
          : 'Review cross-profile sharing, omitted cloud context and cloud retries.'
      )
    },
    async send(chat, input, { draft = false } = {}) {
      if (draft) {
        input = drafts.get(chat.id)
        if (input === undefined) throw Error('No unsent draft in this chat.')
      }
      if (input !== undefined) drafts.set(chat.id, input)
      const opts = {
        provider: chat.provider,
        model: chat.model,
        effort: chat.effort,
        revision: chat.revision
      }
      try {
        for (;;) {
          const review = preview(chat.id, input, opts)
          if (always || draft || review.requiresReview || opts.noHistory || opts.include) {
            notify(present(describe(review)))
            const choice = (
              await ask('Type send, clean, or keep followed by turn IDs. Enter cancels › ')
            )?.trim()
            if (choice === 'clean') {
              opts.noHistory = true
              delete opts.include
              continue
            }
            if (choice?.startsWith('keep ')) {
              opts.include = choice.slice(5).trim().split(/\s+/)
              delete opts.noHistory
              continue
            }
            if (choice !== 'send') {
              notify('Cancelled.' + (input !== undefined ? ' Use /draft to try again.' : ''))
              return null
            }
          } else if (review.omitted)
            notify(review.omitted + ' earlier pairs omitted. Use /review to inspect future requests.')
          const result = await exchange(chat.id, input, notify, { ...opts, confirm: review.token })
          chat.revision = review.chat.revision + 2
          drafts.delete(chat.id)
          return result
        }
      } catch (error) {
        // Reload explicitly so a changed destination is visible before retry.
        if (error.saved) {
          drafts.delete(chat.id)
          if (error.revision === chat.revision + 2) chat.revision = error.revision
        }
        if (drafts.has(chat.id))
          notify('Draft kept in memory. Use /history to reload, then /draft to review it.')
        throw error
      }
    }
  }
}

async function inChat(chat, ask) {
  const conversation = state.transcript(chat.id, { limit: 4 })
  let current = conversation.chat
  const sender = interactiveSender(ask, (s) => console.log(s))
  async function submit(input, draft = false) {
    const turn = await sender.send(current, input, { draft })
    if (turn) console.log(present(replyLabel(turn) + ' › ' + turn.answer))
  }
  showTranscript(conversation)
  console.log(
    'Enter a message. /history · /branch · /models · /connect · /model · /review · /draft · /retry · /back'
  )
  if (state.remote(current.provider)) console.log(cloudNotice(current.provider))
  let input
  while ((input = await ask('chat › ')) !== null) {
    const line = input.trim()
    if (!line) continue
    try {
      if (!line.startsWith('/')) {
        await submit(line)
        continue
      }
      const [name, ...args] = commandWords(line)
      const command = canonical(name)
      if (['/back', '/exit'].includes(command)) return
      if (command === '/branch') {
        const [at, ...title] = args
        if (!at) throw Error('Use /branch TURN_ID [title]. Use /history to see turn IDs.')
        const branch = state.branch(current.id, at, title.join(' '), current)
        const copied = state.transcript(branch.id, { limit: 4 })
        current = copied.chat
        showTranscript(copied)
        if (state.remote(current.provider)) console.log(cloudNotice(current.provider))
      } else if (command === '/history') {
        const latest = state.transcript(current.id)
        current = latest.chat
        showTranscript(latest)
        if (state.remote(current.provider)) console.log(cloudNotice(current.provider))
      } else if (command === '/retry') await submit()
      else if (command === '/draft') await submit(undefined, true)
      else if (command === '/review') sender.toggle()
      else if (command === '/models') console.log(modelGuide())
      else if (command === '/connect') await accountCommand('connect', args)
      else if (command === '/status') console.log(present((await accountCommand('status', args)).detail))
      else if (command === '/model') {
        if (!args.length) {
          announce(current)
          console.log(modelUsage)
        } else {
          if (args.length > 3) throw Error(modelUsage)
          current = setProvider(current.id, args[0], args[1], args[2], current)
          announce(current)
        }
      } else console.log(help)
    } catch (error) {
      console.error(present(error.message))
    }
  }
}

async function openChat(chat, ask) {
  if (ask) return inChat(chat, ask)
  const terminal = createInterface({ input: process.stdin, output: process.stdout })
  let closed = false
  terminal.once('close', () => {
    closed = true
  })
  const lines = terminal[Symbol.asyncIterator]()
  try {
    return await inChat(chat, async (prompt) => {
      if (!process.stdout.isTTY) process.stdout.write(prompt)
      else if (!closed) {
        terminal.setPrompt(prompt)
        terminal.prompt()
      }
      const next = await lines.next()
      return next.done ? null : next.value
    })
  } finally {
    terminal.close()
  }
}

async function stdinMessage() {
  const chunks = []
  let bytes = 0
  for await (const chunk of process.stdin) {
    bytes += chunk.length
    if (bytes > 65536) throw Error('Message input exceeds 64 KiB.')
    chunks.push(chunk)
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
}

export async function chatCommand(args, { ask } = {}) {
  const [command = 'list', ...rest] = args
  if (['--help', 'help'].includes(command)) return console.log(help)
  const str = { type: 'string' },
    flag = { type: 'boolean' },
    json = { json: flag }
  const model = { provider: str, model: str, effort: str }
  const expected = { 'expect-provider': str, 'expect-revision': str }
  const context = {
    ...json, ...expected, 'no-history': flag, include: { ...str, multiple: true },
    attach: { ...str, multiple: true }, 'without-attachments': flag,
    access: str, workspace: str, commands: str, edits: str, network: str
  }
  const dispatch = { ...context, confirm: str, 'request-id': str, events: flag, 'approval-dir': str, 'keep-attachments': flag }
  const options = {
    providers: json,
    connect: {},
    status: json,
    list: json,
    new: { ...model, ...json, 'no-open': flag },
    show: { ...json, limit: str, before: str },
    resume: { last: flag },
    branch: { ...json, ...expected, at: str, title: str, 'no-open': flag },
    configure: { ...json, ...model, ...expected },
    preview: { ...context, stdin: flag, retry: flag },
    send: { ...dispatch, stdin: flag },
    retry: dispatch
  }
  if (!Object.hasOwn(options, command)) throw Error('See chat --help for available commands.')
  const { values: v, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: options[command]
  })
  const output = (data, plain) => (v.json ? console.log(JSON.stringify(data, null, 2)) : plain(data))
  const invalid = () => {
    throw Error('Check the arguments in chat --help.')
  }
  if (command === 'providers') {
    if (positionals.length) invalid()
    return output(catalog(), () => console.log(modelGuide()))
  }
  if (command === 'connect' || command === 'status') {
    const result = await accountCommand(command, positionals)
    if (command === 'status') output(result, (r) => console.log(present(r.detail)))
    return
  }
  if (command === 'new') {
    const chat = createChat(positionals.join(' '), v.provider, v.model, v.effort)
    if (!v.json && !v['no-open'] && (ask || process.stdin.isTTY)) return openChat(chat, ask)
    return output(chat, announce)
  }
  if (command === 'list') {
    if (positionals.length) invalid()
    return output(state.listChats(), (chats) => {
      if (!chats.length) console.log('No chats yet. Use chat new.')
      for (const chat of chats) console.log(chatLabel(chat) + '  ·  ' + chat.updated)
    })
  }
  const [id, ...message] = positionals
  if (command === 'resume') {
    if (v.last ? positionals.length !== 0 : positionals.length !== 1) invalid()
    return openChat(state.getChat(id, v.last), ask)
  }
  if (!id) invalid()
  const opts = {
    provider: v['expect-provider'],
    revision: v['expect-revision'] === undefined ? undefined : state.number(v['expect-revision']),
    confirm: v.confirm,
    requestId: v['request-id'],
    noHistory: v['no-history'],
    include: v.include,
    attach: v.attach,
    keepAttachments: v['keep-attachments'],
    withoutAttachments: v['without-attachments'],
    access: v.access,
    workspace: v.workspace,
    commands: v.commands,
    edits: v.edits,
    network: v.network,
    approvalDir: v['approval-dir'],
    onEvent: v.events ? (event) => process.stdout.write(JSON.stringify(event) + '\n') : undefined
  }
  if (opts.approvalDir && !v.events) throw Error('Use --approval-dir with --events.')
  if (command === 'branch') {
    if (message.length || v.at === undefined) invalid()
    const branch = state.branch(id, v.at, v.title, opts)
    if (!v.json && !v['no-open'] && (ask || process.stdin.isTTY)) return openChat(branch, ask)
    return output(branch, announce)
  }
  if (command === 'show' || command === 'configure') {
    if (message.length) invalid()
    if (command === 'show') return output(state.transcript(id, v), showTranscript)
    return output(setProvider(id, v.provider, v.model, v.effort, opts), announce)
  }
  const retry = command === 'retry' || v.retry
  if (retry ? v.stdin || message.length : Boolean(v.stdin) === Boolean(message.length)) invalid()
  const input = retry ? undefined : v.stdin ? await stdinMessage() : message.join(' ')
  if (command === 'preview')
    return output(preview(id, input, opts), (r) =>
      console.log(present(describe(r)) + '\n--confirm ' + r.token)
    )
  const turn = await exchange(id, input, v.json || v.events ? null : (s) => console.log(present(s)), opts)
  if (v.events) {
    opts.onEvent({ type: 'receipt', receipt: turn })
    return
  }
  return output(turn, (r) => console.log(present(replyLabel(r) + ' › ' + r.answer)))
}
