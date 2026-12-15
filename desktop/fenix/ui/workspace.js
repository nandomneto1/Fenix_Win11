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
const drafts = new Map()
const requests = new Map()
let requestId = 0
let project = projects[0]
let selection = { provider: 'demo', model: '' }
let active = null
let chats = []
let busy = false
let catalog = []
let delivery = {}
call('providers').then(result => { catalog = result }).catch(error => status(error.message))

document.documentElement.dataset.theme = storage.read('theme', 'dark')
chrome.webview.addEventListener('message', ({ data }) => {
  if (data.ticket) {
    const allow = window.confirm('Allow this action once?\n' + JSON.stringify(data.action, null, 2))
    chrome.webview.postMessage({ ticket: data.ticket, allow })
    return
  }
  if (data.progress) return status(data.progress)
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
  for (const name of projects) {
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
    group.append(toggle)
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
  $('caption').textContent = active?.title || 'New chat'
  $('welcome-project').textContent = project
  $('context-project').textContent = '▱   ' + project + '   ···'
  $('model').textContent = (selection.model || titleOf(selection.provider)) + ' ⌄'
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
  for (const { id, prompt, answer } of result.turns) {
    const you = item('div', '', 'bubble you')
    you.append(item('strong', 'You', 'speaker'), document.createTextNode(prompt))
    const reply = item('div', '', 'bubble')
    reply.append(item('strong', 'FenixCLI', 'speaker'), document.createTextNode(answer || 'No reply was recorded for this turn.'))
    if (!answer && id === result.turns.at(-1).id) reply.append(button('Retry', () => {
      if (busy || $('message').value) return status('Save or clear the current draft before retrying.')
      delivery.retry = true
      $('composer').requestSubmit()
    }, 'more'))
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

function chooseModel() {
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
  const levels = () => {
    const service = catalog.find(entry => entry.id === provider.value)
    const choice = service?.models.find(entry => entry.id === remoteModel.value)
    effort.replaceChildren(...(choice?.levels || []).map(value => new Option(value, value)))
    if (choice?.levels.includes(selection.effort)) effort.value = selection.effort
  }
  remoteModel.onchange = levels
  const update = () => {
    const service = catalog.find(entry => entry.id === provider.value)
    remoteLabel.hidden = levelLabel.hidden = !service
    remoteModel.replaceChildren(...(service?.models || []).map(entry => new Option(entry.label || entry.id, entry.id)))
    if (service?.models.some(entry => entry.id === selection.model)) remoteModel.value = selection.model
    levels()
    modelLabel.hidden = provider.value === 'demo' || Boolean(service)
    model.required = !modelLabel.hidden
  }
  provider.addEventListener('change', update)
  update()
  const form = item('form', '', 'dialog-fields')
  form.append(selectionLabel, modelLabel, remoteLabel, levelLabel, item('button', 'Use provider', 'new'))
  form.addEventListener('submit', event => {
    event.preventDefault()
    selection = { provider: provider.value, model: provider.value === 'demo' ? '' : remoteModel.value || model.value.trim(), effort: effort.value || 'default' }
    $('modal').close()
    render()
  })
  dialog('Choose a provider', form, item('p', 'Sign in from Terminal with /connect and the provider ID. Account requests require review before sending.'))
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
    const request = { id: active?.id, text, ...selection, options: delivery }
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
    status(response.error || '')
    chats = await call('list')
    renderLibrary()
  } catch (error) {
    report(error)
  } finally {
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
$('details').addEventListener('click', () => dialog('Conversation details',
  item('p', active?.title || 'New chat'),
  item('p', 'Project: ' + project),
  item('p', 'Provider: ' + titleOf(selection.provider))))
$('model').addEventListener('click', chooseModel)
$('terminal').addEventListener('click', () => call('terminal').catch(report))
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
    field.focus()
    status('')
  } catch (error) { report(error) }
})
document.addEventListener('keydown', event => {
  if (!event.ctrlKey || event.altKey || event.shiftKey) return
  const controls = { b: 'toggle-rail', i: 'details', n: 'new' }
  const action = controls[event.key.toLowerCase()]
  if (!action) return
  event.preventDefault()
  $(action).click()
})

render()
call('list').then(result => { chats = result; renderLibrary() }).catch(report)
