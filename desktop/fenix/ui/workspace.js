const $ = id => document.getElementById(id)
const storage = {
  read(key, fallback) {
    try { return JSON.parse(localStorage.getItem('fenix.' + key)) ?? fallback } catch { return fallback }
  },
  write(key, value) { localStorage.setItem('fenix.' + key, JSON.stringify(value)) }
}

const projects = storage.read('projects', ['Workspace'])
const assignment = storage.read('assignment', {})
const pinned = new Set(storage.read('pinned', []))
const collapsed = new Set(storage.read('collapsed', []))
const expanded = new Set()
const drafts = new Map(storage.read('drafts',[]))
function persistDraft() {
  const value = $('message').value
  if (value) drafts.set(draftKey(),value)
  else drafts.delete(draftKey())
  storage.write('drafts',[...drafts].filter(([,v])=>v))
}
$('message').addEventListener('input',persistDraft)
const requests = new Map()
let requestId = 0
let liveRequest = null
let project = projects[0]
let selection = { provider: 'demo', model: '' }
let active = null
let chats = []
let busy = false
let catalog = []
let delivery = {}

document.documentElement.dataset.theme = storage.read('theme', 'dark')
chrome.webview.addEventListener('message', ({ data }) => {
  if (data.commandOutput || data.terminal) return
  if (data.ticket) {
    const allow = window.confirm('Allow this action once?\n' + JSON.stringify(data.action, null, 2))
    chrome.webview.postMessage({ ticket: data.ticket, allow })
    return
  }
  if (data.live) {
    const event = data.live
    if (event.type === 'project') {
      storage.write('lastCode',event.projectId)
      if (!dirty()) library = undefined
      return
    }
    if (data.request !== liveRequest) return
    if (event.type === 'text') {
      $('stream').hidden = false
      $('welcome').hidden = true
      $('stream').append(document.createTextNode(event.text))
      $('conversation').scrollTop = $('conversation').scrollHeight
    } else if (event.type === 'usage') status('Context · ' + (event.used ?? '—') + ' / ' + (event.limit ?? '—'))
    else status(event.type === 'tool' ? event.name + ' · ' + event.status : event.text)
    return
  }
  const request = requests.get(data.request)
  if (!request) return
  requests.delete(data.request)
  if (data.error) request.reject(Error(data.error))
  else request.resolve(data.result)
})

function call(command, fields = {}) {
  return new Promise((resolve, reject) => {
    const request = ++requestId
    requests.set(request, { resolve, reject })
    if (command === 'send' && busy) liveRequest = request
    try { chrome.webview.postMessage({ request, command, ...fields }) }
    catch (error) { requests.delete(request); reject(error) }
  })
}

function item(tag, text, className = '') {
  const element = document.createElement(tag)
  element.textContent = text
  element.className = className
  return element
}

function button(text, action, className = '') {
  const element = item('button', text, className)
  element.type = 'button'
  element.addEventListener('click', action)
  return element
}

const titleOf = provider => ({ demo: 'Offline demo', ollama: 'Ollama', llamacpp: 'llama.cpp' })[provider] || catalog.find(entry => entry.id === provider)?.label || 'Unavailable account'
const groupOf = chat => Object.hasOwn(assignment, chat.id) ? assignment[chat.id] : projects[0]
const draftKey = () => active?.id || 'new:' + project
const status = text => { $('status').textContent = text }
const report = error => status(error.message)

function dialog(title, ...nodes) {
  $('modal-title').textContent = title
  $('modal-body').replaceChildren(...nodes)
  if (!$('modal').open) $('modal').showModal()
}

function askProject(action) {
  const options = projects.map(name => button(name, () => {
    $('modal').close()
    action(name)
  }, 'option'))
  options.push(button('+ New project', () => {
    const label = item('label', 'Project name')
    const name = document.createElement('input')
    name.maxLength = 64
    name.required = true
    label.append(name)
    const form = item('form', '', 'dialog-fields')
    const submit = item('button', 'Create project', 'new')
    form.append(label, submit)
    form.addEventListener('submit', event => {
      event.preventDefault()
      const chosen = name.value.trim()
      if (!chosen) return
      if (!projects.includes(chosen)) projects.push(chosen)
      storage.write('projects', projects)
      $('modal').close()
      action(chosen)
    })
    dialog('New project', form)
    name.focus()
  }, 'option'))
  dialog('Choose project', ...options)
}

function chooseProject(name) {
  drafts.set(draftKey(), $('message').value)
  project = name
  if (active) {
    assignment[active.id] = name
    storage.write('assignment', assignment)
  }
  $('message').value = drafts.get(draftKey()) || ''
  render()
}

function chatRow(chat) {
  const row = item('div', '', 'row chat' + (active?.id === chat.id ? ' selected' : ''))
  const name = button(chat.title, () => reopen(chat.id).catch(report))
  name.title = chat.title
  const actions = button('···', () => dialog(chat.title,
    button(pinned.has(chat.id) ? 'Unpin chat' : 'Pin chat', () => {
      if (pinned.has(chat.id)) pinned.delete(chat.id)
      else pinned.add(chat.id)
      storage.write('pinned', [...pinned])
      $('modal').close()
      render()
    }, 'option'),
    button('Move to project', () => askProject(name => {
      assignment[chat.id] = name
      storage.write('assignment', assignment)
      if (active?.id === chat.id) project = name
      render()
    }), 'option')
  ), 'action')
  actions.setAttribute('aria-label', 'Chat actions')
  row.append(name, actions)
  return row
}

function renderLibrary() {
  const target = $('library')
  const query = $('search').value.trim().toLocaleLowerCase()
  const matches = chats.filter(chat => (chat.title + ' ' + groupOf(chat)).toLocaleLowerCase().includes(query))
  target.replaceChildren()
  const pins = matches.filter(chat => pinned.has(chat.id))
  if (pins.length) target.append(item('h2', 'Pinned', 'section-title'), ...pins.map(chatRow))

  const heading = item('h2', 'Projects', 'section-title')
  const add = button('+', () => askProject(chooseProject))
  add.setAttribute('aria-label', 'Add or choose project')
  heading.append(add)
  target.append(heading)
  for (const name of [...projects].sort((a,b)=>Number(pinned.has('group:'+b))-Number(pinned.has('group:'+a)))) {
    const children = matches.filter(chat => groupOf(chat) === name)
    if (query && !children.length && !name.toLocaleLowerCase().includes(query)) continue
    const closed = collapsed.has(name) && !query
    const group = item('div', '', 'row')
    const toggle = button((closed ? '›' : '⌄') + '   ▱  ' + name, () => {
      if (collapsed.has(name)) collapsed.delete(name)
      else collapsed.add(name)
      storage.write('collapsed', [...collapsed])
      renderLibrary()
    })
    toggle.setAttribute('aria-expanded', String(!closed))
    const marker = 'group:' + name
    const menu = button('···', () => {
      const pin = button(pinned.has(marker) ? 'Unpin project' : 'Pin project', () => {
        if (pinned.has(marker)) pinned.delete(marker)
        else pinned.add(marker)
        storage.write('pinned',[...pinned])
        $('modal').close()
        renderLibrary()
      },'option')
      const remove = button('Remove project grouping', () => {
        if (!confirm('Move these chats to the default workspace? The conversations and source files will be kept.')) return
        projects.splice(projects.indexOf(name),1)
        for (const key of Object.keys(assignment)) if (assignment[key] === name) delete assignment[key]
        pinned.delete(marker)
        collapsed.delete(name)
        storage.write('projects',projects)
        storage.write('pinned',[...pinned])
        storage.write('collapsed',[...collapsed])
        storage.write('assignment',assignment)
        if (project === name) project = projects[0]
        $('modal').close()
        render()
      },'option')
      dialog(name,pin,...(name === projects[0] ? [] : [remove]))
    },'action')
    menu.title = 'Project actions'
    group.append(toggle,menu)
    target.append(group)
    if (closed) continue
    const shown = query || expanded.has(name) ? children : children.slice(0, 5)
    if (!shown.length) target.append(item('div', 'No chats', 'empty'))
    else target.append(...shown.map(chatRow))
    if (shown.length < children.length)
      target.append(button('Show more', () => { expanded.add(name); renderLibrary() }, 'more'))
  }
}

function render() {
  if (!$('dock').hidden && $('shell-type').value === 'commands') showCommands().catch(report)
  if (!$('inspector').hidden) drawInspector().catch(report)
  $('caption').textContent = active?.title || 'New chat'
  $('welcome-project').textContent = project
  $('context-project').textContent = '▱   ' + project + '   ···'
  renderModel()
  renderLibrary()
}

function showConversation(result) {
  active = result.chat
  selection = { provider: active.provider, model: active.model || '', effort: active.effort }
  project = groupOf(active)
  const transcript = $('transcript')
  transcript.replaceChildren()
  if (result.hasMore) transcript.append(button('Load earlier messages', async () => {
    if (busy) return
    busy = true
    try {
      const earlier = await call('show', { id: active.id, turn: result.turns[0].id })
      const view = $('conversation')
      const previous = view.scrollHeight - view.scrollTop
      showConversation({ ...result, turns: earlier.turns.concat(result.turns), hasMore: earlier.hasMore })
      view.scrollTop = view.scrollHeight - previous
    } catch (error) { report(error) }
    finally { busy = false }
  }, 'more'))
  for (const { id, prompt, answer, attempts } of result.turns) {
    const you = item('div', '', 'bubble you')
    you.append(item('strong', 'You · Turn ' + id, 'speaker'), document.createTextNode(prompt))
    const reply = item('div', '', 'bubble')
    reply.append(item('strong', 'FenixCLI', 'speaker'), document.createTextNode(answer || 'No reply was recorded for this turn.'))
    you.append(button('Copy', () => copyPlain(prompt), 'more'))
    if (answer) reply.append(button('Copy', () => copyPlain(answer), 'more'))
    if (attempts?.length) reply.append(button('Activity and usage', () => {
      const panel = item('div','','tool')
      for (const attempt of attempts)
        panel.append(item('strong', attempt.provider + ' · ' + attempt.status), item('pre', JSON.stringify(attempt, null, 2)))
      dialog('Activity and usage',panel)
    }, 'more'))
    if (!answer && attempts?.at(-1)?.attachments?.length) reply.append(button('Retry without attachments', () => {
      if (busy || $('message').value) return status('Save or clear the current draft before retrying.')
      delivery = { retry:true, withoutAttachments:true }
      $('composer').requestSubmit()
    }, 'more'))
    if (!answer && id === result.turns.at(-1).id) reply.append(button('Retry', () => {
      if (busy || $('message').value) return status('Save or clear the current draft before retrying.')
      delivery.retry = true
      $('composer').requestSubmit()
    }, 'more'))
    if (answer && /(?:\x60{3}|~~~)/.test(answer)) reply.append(button('Open in Code', () => openEditor({ answer, chat: active.id, turn: id, title: active.title }).catch(report), 'more'))
    if (answer) reply.append(button('Branch from this turn', async () => {
      if (busy) return
      try {
        const branch = await call('branch', { id: result.chat.id, turn: id, text: 'Branch: ' + result.chat.title })
        assignment[branch.chat.id] = project
        storage.write('assignment', assignment)
        chats = await call('list')
        await reopen(branch.chat.id)
      } catch (error) { report(error) }
    }, 'more'))
    transcript.append(you, reply)
  }
  transcript.hidden = !result.turns.length
  $('welcome').hidden = !transcript.hidden
  $('conversation').scrollTop = $('conversation').scrollHeight
  render()
}

async function reopen(id) {
  closeEditor()
  if (busy) return
  busy = true
  try {
    drafts.set(draftKey(), $('message').value)
    const result = await call('show', { id })
    delivery = {}
    $('access').textContent = '⬡  Chat only'
    showConversation(result)
    $('message').value = drafts.get(draftKey()) || ''
    status('')
  } finally { busy = false }
}

function newChat() {
  closeEditor()
  if (busy) return
  drafts.set(draftKey(), $('message').value)
  active = null
  delivery = {}
  $('access').textContent = '⬡  Chat only'
  $('transcript').hidden = true
  $('welcome').hidden = false
  $('message').value = drafts.get(draftKey()) || ''
  status('')
  render()
  $('message').focus()
}

function modelName(id) {
  return id.replace(/^gpt-([\d.]+)(?:-(\w+))?$/, (_, version, family) =>
    'GPT-' + version + (family ? ' ' + family[0].toUpperCase() + family.slice(1) : ''))
}

function renderModel() {
  const name = selection.provider === 'codex' ? modelName(selection.model) :
    selection.model || titleOf(selection.provider)
  const mode = selection.effort === 'persistent' ? ' · Persistent' :
    selection.effort && selection.effort !== 'default' ? ' · ' + selection.effort : ''
  $('model').textContent = 'Model · ' + name + mode + ' ⌄'
  $('model').title = 'Choose a model · ' + name + mode
}

function chooseModel() {
  if (busy) return
  const service = catalog.find(entry => entry.id === 'codex')
  if (!service?.models.length) return chooseProvider()
  const list = item('div', '', 'model-list')
  const addChoice = (model, effort) => {
    const persistent = effort === 'persistent'
    const name = modelName(model.id) + (persistent ? ' · Persistent' : '')
    const option = button(name, () => {
      selection = { provider: service.id, model: model.id, effort }
      $('modal').close()
      renderModel()
      $('message').focus()
    }, 'model-choice')
    const selected = selection.provider === service.id && selection.model === model.id &&
      (selection.effort || 'default') === effort
    option.setAttribute('aria-pressed', String(selected))
    if (persistent) option.append(item('small', 'Up to 24 hours · May use more quota. Keep FenixCLI open.'))
    list.append(option)
  }
  for (const model of service.models) {
    addChoice(model, 'default')
    if (model.levels.includes('persistent')) addChoice(model, 'persistent')
  }
  const settings = button('All providers, sign-in and reasoning levels →', chooseProvider, 'model-settings')
  dialog('Choose a model', item('p', service.label, 'model-group'), list, settings)
}

function chooseProvider() {
  if (busy) return
  const selectionLabel = item('label', 'Provider')
  const provider = document.createElement('select')
  for (const key of ['demo', 'ollama', 'llamacpp', ...catalog.map(entry => entry.id)]) {
    const option = item('option', titleOf(key))
    option.value = key
    provider.append(option)
  }
  provider.value = [...provider.options].some(option => option.value === selection.provider) ? selection.provider : 'demo'
  selectionLabel.append(provider)
  const modelLabel = item('label', 'Model name')
  const model = document.createElement('input')
  model.maxLength = 127
  model.value = selection.model
  modelLabel.append(model)
  const remoteModel = document.createElement('select')
  const effort = document.createElement('select')
  const remoteLabel = item('label', 'Account model')
  const levelLabel = item('label', 'Reasoning effort')
  remoteLabel.append(remoteModel)
  levelLabel.append(effort)
  const account = item('div','','tools')
  const info = item('p','')
  account.append(button('Check status',async () => {
    info.textContent = 'Checking…'
    try { info.textContent = await call('tool',{text:'chat status ' + provider.value}) }
    catch (error) { info.textContent = error.message }
  },'new'),button('Connect',() => {
    $('modal').close()
    openTerminal('account',undefined,true,provider.value).catch(report)
  },'new'),info)
  const duration = item('small', 'Persistent can run for up to 24 hours and use more of your quota. Keep FenixCLI open. Your tool permissions stay the same.')
  levelLabel.append(duration)
  const showDuration = () => { duration.hidden = effort.value !== 'persistent' }
  effort.onchange = showDuration
  const levels = () => {
    const service = catalog.find(entry => entry.id === provider.value)
    const choice = service?.models.find(entry => entry.id === remoteModel.value)
    effort.replaceChildren(...(choice?.levels || []).map(value =>
      new Option(value === 'persistent' ? 'Persistent (up to 24 hours)' : value, value)))
    if (choice?.levels.includes(selection.effort) && (selection.effort !== 'persistent' ||
        (selection.provider === provider.value && selection.model === choice.id))) effort.value = selection.effort
    showDuration()
  }
  remoteModel.onchange = levels
  const update = () => {
    const service = catalog.find(entry => entry.id === provider.value)
    info.textContent = ''
    account.hidden = remoteLabel.hidden = levelLabel.hidden = !service
    remoteModel.replaceChildren(...(service?.models || []).map(entry => new Option(entry.label || entry.id, entry.id)))
    if (service?.models.some(entry => entry.id === selection.model)) remoteModel.value = selection.model
    levels()
    modelLabel.hidden = provider.value === 'demo' || Boolean(service)
    model.required = !modelLabel.hidden
  }
  provider.addEventListener('change', update)
  update()
  const form = item('form', '', 'dialog-fields')
  form.append(selectionLabel, modelLabel, remoteLabel, levelLabel, account, item('button', 'Use provider', 'new'))
  form.addEventListener('submit', event => {
    event.preventDefault()
    selection = { provider: provider.value, model: provider.value === 'demo' ? '' : remoteModel.value || model.value.trim(), effort: effort.value || 'default' }
    $('modal').close()
    render()
  })
  dialog('Choose a provider', form, item('p', 'Connect opens the official sign-in client in the integrated terminal. Account requests require review before sending.'))
}

$('composer').addEventListener('submit', async event => {
  event.preventDefault()
  const text = $('message').value.trim() || (delivery.retry ? 'Retry' : delivery.attach?.length ? 'Review the attachments.' : '')
  if ((!text && !delivery.attach?.length && !delivery.retry) || busy) return
  const previous = draftKey()
  busy = true
  $('send').disabled = true
  $('message').readOnly = true
  status(selection.provider === 'demo' ? 'Saving message…' : 'Waiting for the model…')
  try {
    const request = { id: active?.id, text, ...selection, options: { ...delivery, review: storage.read("review",false) } }
    let response = await call('send', request)
    if (response.review) {
      const review = response.review
      const approved = await reviewRequest(review)
      if (!approved) {
        assignment[response.chat.id] = project
        storage.write('assignment', assignment)
        drafts.delete(previous)
        chats = await call('list')
        showConversation(response)
        persistDraft()
        status('Draft kept. Nothing sent.')
        return
      }
      response = await call('send', { ...request, id: response.chat.id, confirm: review.token })
    }
    delivery = {}
    $('access').textContent = '⬡  Chat only'
    assignment[response.chat.id] = project
    storage.write('assignment', assignment)
    if (!response.error || response.saved) {
      drafts.delete(previous)
      $('message').value = ''
    }
    showConversation(response)
    persistDraft()
    status(response.error || '')
    chats = await call('list')
    renderLibrary()
  } catch (error) {
    report(error)
  } finally {
    liveRequest = null
    $('stream').replaceChildren()
    $('stream').hidden = true
    $('welcome').hidden = !$('transcript').hidden
    delete delivery.retry
    busy = false
    $('send').disabled = false
    $('message').readOnly = false
    $('message').focus()
  }
})

$('message').addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault()
    $('composer').requestSubmit()
  }
})
$('new').addEventListener('click', newChat)
$('welcome-project').addEventListener('click', () => { if (!busy) askProject(chooseProject) })
$('context-project').addEventListener('click', () => { if (!busy) askProject(chooseProject) })
$('search').addEventListener('input', renderLibrary)
$('toggle-rail').addEventListener('click', () => $('layout').classList.toggle('collapsed'))
$('theme').addEventListener('click', () => {
  const theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'
  document.documentElement.dataset.theme = theme
  storage.write('theme', theme)
})
$('details').addEventListener('click', () => toggleInspector())
$('model').addEventListener('click', chooseModel)

$('apps').addEventListener('click', event => {
  const app = event.target.dataset.app
  if (!app) return
  $('apps').open = false
  call(app).catch(report)
})
$('attach').addEventListener('click', () => { if (!busy) $('file').click() })
$('file').addEventListener('change', async () => {
  const file = $('file').files[0]
  $('file').value = ''
  if (!file || busy) return
  if (file.size > 20000) return status('Choose a text file smaller than 20 KB.')
  try {
    const field = $('message')
    const addition = '\n\nAttachment: ' + file.name + '\n' + await file.text()
    if (field.value.length + addition.length > field.maxLength) return status('The message and attachment exceed 20,000 characters.')
    field.value += addition
    persistDraft()
    field.focus()
    status('')
  } catch (error) { report(error) }
})
document.addEventListener('keydown', event => {
  if (!event.ctrlKey || event.altKey || event.shiftKey) return
  if ($('modal').open || event.target.closest('.terminal-screen')) return
  const controls = { b: 'toggle-rail', i: 'details', n: 'new' }
  const action = controls[event.key.toLowerCase()]
  if (!action) return
  event.preventDefault()
  $(action).click()
})

$('message').value = drafts.get(draftKey()) || ''
render()
call('providers').then(result => { catalog = result }).catch(report).finally(() => {
  $('model').disabled = false
  renderModel()
})
call('list').then(result => { chats = result; renderLibrary() }).catch(report)
