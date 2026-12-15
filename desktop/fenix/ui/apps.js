const apps = [
  ['chat', 'Chat'], ['skills', 'Skills'], ['brain', 'IA Brain'], ['atlas', 'Atlas'],
  ['tasks', 'Tasks'], ['plugins', 'Plugins'], ['files', 'Files'], ['schedule', 'Schedule'],
  ['code', 'Code'], ['bot', 'Grok Bot'], ['commands', 'Commands'], ['terminal', 'Terminal'], ['shell', 'PowerShell'], ['agents', 'Assistants']
]

const actions = {
  skills: [
    ['Installed', 'skills list'], ['Install', 'skills install', 'Skill folder'],
    ['Show', 'skills show', 'Name'], ['Enable', 'skills enable', 'Name'],
    ['Disable', 'skills disable', 'Name'], ['Import', 'skills import', 'Catalog folder'],
    ['Move to Trash', 'skills delete', 'Name']
  ],
  plugins: [
    ['Installed', 'plugins list'], ['Add', 'plugins add', 'Name', '--url', 'HTTPS endpoint'],
    ['Show', 'plugins show', 'Name'], ['Enable', 'plugins enable', 'Name'],
    ['Disable', 'plugins disable', 'Name'], ['Delete', 'plugins delete', 'Name']
  ],
  tasks: [
    ['Sessions', 'list'], ['Create', 'new', 'Git root', '--file', 'Relative file', '--issue', 'Task', '--defer-plan'],
    ['Resume', 'resume', 'Session ID'], ['Plan', 'plan', 'Session ID'],
    ['Approve', 'approve', 'Session ID', 'Receipt'], ['Deny', 'deny', 'Session ID'],
    ['Undo', 'undo', 'Session ID', 'Receipt'], ['History', 'history', 'Session ID'],
    ['Permissions', 'permissions list'], ['Activity', 'automation history']
  ],
  schedule: [
    ['Scheduled reviews', 'automation list'],
    ['Repeat', 'automation add', 'Session ID', '--every', 'Interval (e.g. 2h)'],
    ['One time', 'automation add', 'Session ID', '--at', 'ISO time with offset'],
    ['Daily', 'automation add', 'Session ID', '--daily', 'HH:MM', '--tz', 'IANA time zone'],
    ['Cancel', 'automation cancel', 'Job ID'], ['History', 'automation history'],
    ['Worker status', 'automation status'], ['Start worker', 'automation start'], ['Stop worker', 'automation stop']
  ],
  commands: [
    ['Help', '--help'], ['Diagnostics', 'doctor'], ['Projects', 'projects'],
    ['Providers', 'chat providers'], ['Vault search', 'vault search', 'Search text']
  ]
}

function field(label, value = '', type = 'text') {
  const wrapper = item('label', label)
  const input = document.createElement('input')
  input.type = type
  input.value = value
  wrapper.append(input)
  return { wrapper, input }
}

function toolsPage(key, title) {
  const panel = item('div', '', 'tool')
  const controls = item('div', '', 'tools')
  const output = item('pre', '')
  const form = item('form', '', 'dialog-fields')
  const line = field('Issuework command')
  form.append(line.wrapper, item('button', 'Run', 'new'))
  const execute = async () => {
    output.textContent = 'Running…'
    form.inert = controls.inert = true
    try { output.textContent = await call('tool', { text: line.input.value }) || 'No entries yet.' }
    catch (error) { output.textContent = error.message }
    finally { form.inert = controls.inert = false }
  }
  form.onsubmit = event => { event.preventDefault(); execute() }
  function select([label, command, ...fields]) {
    const values = fields.map(name => name.startsWith('--') ? name : field(name))
    const configure = item('form', '', 'dialog-fields')
    const updateLine = () => {
      line.input.value = [command, ...values.map(value =>
        typeof value === 'string' ? value : "'" + value.input.value.replaceAll("'", "'\\''") + "'"
      )].join(' ')
    }
    for (const value of values) {
      if (typeof value !== 'string') {
        value.input.oninput = updateLine
        configure.append(value.wrapper)
      }
    }
    panel.replaceChildren(controls, configure, form, output)
    updateLine()
    if (!values.length && !['automation start', 'automation stop'].includes(command)) execute()
    else output.textContent = 'Review the command, then choose Run.'
  }
  for (const action of actions[key]) controls.append(button(action[0], () => select(action), 'new'))
  if (key === 'schedule') controls.prepend(button('Reminders', reminderPage, 'new'))
  dialog(title, panel)
  select(actions[key][0])
}

async function recordsPage(key, title) {
  const panel = item('div', '', 'tool')
  dialog(title, panel)
  if (key === 'code') buildControls(panel)
  const rows = await call(key)
  if (!rows.length) panel.append(item('p', key === 'files' ? 'No file attachments in chat history.' : 'No code blocks in saved replies.'))
  for (const record of rows) {
    panel.append(button(record.title + ' · ' + (record.name || record.language || 'Code'), () => {
      $('modal').close()
      reopen(record.id).catch(report)
    }, 'option'))
    if (record.sha256) panel.append(button('Restore local copy', async () => {
      try {
        const bytes = Uint8Array.fromBase64(await call('restore', { id: record.sha256 }))
        download(new Blob([bytes]), record.name)
      } catch (error) { panel.append(item('p', error.message)) }
    }, 'new'))
    if (record.code) {
      const editor = document.createElement('textarea')
      editor.value = record.code
      editor.spellcheck = false
      panel.append(editor, button('Save a copy', () => {
        download(new Blob([editor.value], { type: 'text/plain' }), 'snippet.txt')
      }, 'new'))
    }
  }
  if (key === 'code') panel.append(button('Open a source file in IA Brain', () => call('brain').catch(report), 'new'))
}

function botPage() {
  const panel = item('form', '', 'dialog-fields tool')
  const name = field('Bot name')
  const message = document.createElement('textarea')
  message.placeholder = 'Task for the named Grok routine'
  const output = item('p', '')
  const send = item('button', 'Send to Grok Bot', 'new')
  panel.append(name.wrapper, message, send, output)
  panel.onsubmit = async event => {
    event.preventDefault()
    if (!window.confirm('Send this task to the configured Grok routine?')) return
    send.disabled = true
    try { output.textContent = await call('bot', { bot: name.input.value, text: message.value }) }
    catch (error) { output.textContent = error.message }
    finally { send.disabled = false; refresh().catch(report) }
  }
  const history = item('div', '', 'tool')
  async function refresh() {
    const rows = await call('receipts')
    history.replaceChildren()
    for (const row of rows) {
      history.append(item('p', row.bot + ' · ' + row.request_id + ' · ' + row.status))
      if (row.answer) history.append(item('pre', row.answer))
      else {
        const reply = document.createElement('textarea')
        reply.placeholder = 'Paste JSON with bot, request_id and answer, or leave empty to check the mailbox'
        const result = item('p', '')
        history.append(reply, button('Collect reply', async () => {
          try {
            result.textContent = await call('collect', { id: row.request_id, text: reply.value })
            if (result.textContent !== 'Waiting for a reply.') await refresh()
          } catch (error) { result.textContent = error.message }
        }, 'new'), result)
      }
    }
  }
  panel.append(history)
  refresh().catch(error => { output.textContent = error.message })
  dialog('Grok Bot', panel)
}

function openApp([key, title]) {
  $('apps').open = false
  if ($('modal').open) $('modal').close()
  if (key === 'agents') return agentPage()
  if (key === 'chat') return $('message').focus()
  if (actions[key]) return toolsPage(key, title)
  if (key === 'files' || key === 'code') return recordsPage(key, title).catch(report)
  if (key === 'bot') return botPage()
  return call(key).catch(report)
}

apps.forEach((app, index) => {
  const control = button(app[1], () => openApp(app))
  if (index < 9) control.append(item('small', 'Ctrl+' + (index + 1)))
  $('app-list').append(control)
})
document.addEventListener('keydown', event => {
  if (!event.ctrlKey || event.shiftKey || event.altKey) return
  const key = event.key.toLowerCase()
  if (!/^[1-9j]$/.test(key)) return
  event.preventDefault()
  openApp(apps[key === 'j' ? 10 : Number(key) - 1])
})
document.addEventListener('click', event => {
  if (!$('apps').contains(event.target)) $('apps').open = false
})

function reviewRequest(review) {
  return new Promise(resolve => {
    const controls = item('div', '', 'tool')
    const summary = { provider: review.chat.provider, model: review.chat.model,
      access: review.access, attachments: review.attachments, messages: review.messages }
    let approved = false
    controls.append(item('pre', JSON.stringify(summary, null, 2)), button('Confirm and send', () => {
      approved = true
      $('modal').close()
    }, 'new'))
    dialog('Review outgoing request', controls)
    $('modal').addEventListener('close', () => resolve(approved), { once: true })
  })
}

$('access').onclick = () => {
  if (busy) return
  const panel = item('form', '', 'dialog-fields')
  const access = document.createElement('select')
  for (const [mode, title] of [['none','Chat only'], ['custom','Read only'], ['ask','Ask before actions'], ['auto','Allow edits'], ['full','Full access']])
    access.append(new Option(title, mode))
  access.value = delivery.access || 'none'
  const dir = field('Workspace folder for tool access', delivery.workspace || '')
  const attachment = field('Attachment path (optional)', delivery.attach?.[0] || '')
  const keep = field('Keep a local copy', '', 'checkbox')
  const exclude = field('Exclude previous messages', '', 'checkbox')
  keep.input.checked = !!delivery.keepAttachments
  exclude.input.checked = !!delivery.noHistory
  panel.append(access, dir.wrapper, attachment.wrapper, keep.wrapper, exclude.wrapper,
    item('p', 'Access applies to the next request. Full access allows commands and changes without individual approvals.'),
    item('button', 'Apply to next message', 'new'))
  panel.onsubmit = event => {
    event.preventDefault()
    delivery = { access: access.value, workspace: access.value === 'none' ? undefined : dir.input.value.trim(),
      attach: attachment.input.value ? [attachment.input.value.trim()] : undefined,
      keepAttachments: keep.input.checked, noHistory: exclude.input.checked }
    $('access').textContent = access.selectedOptions[0].text + (delivery.attach ? ' + file' : '')
    $('modal').close()
  }
  dialog('Message context and permissions', panel)
}

function download(blob, name) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 30000)
}

function buildControls(panel) {
  const folder = field('PlatformIO project folder')
  const log = item('pre', '')
  const controls = item('div', '', 'tools')
  async function compile(tests) {
    if (!window.confirm('Build this trusted project? PlatformIO can run scripts and download packages. No upload is requested.')) return
    controls.inert = true
    log.textContent = 'Building…'
    try { log.textContent = await call('build', { text: folder.input.value.trim(), options: { tests } }) }
    catch (error) { log.textContent = error.message }
    finally { controls.inert = false }
  }
  controls.append(button('Build', () => compile(false), 'new'), button('Compile tests', () => compile(true), 'new'))
  panel.prepend(folder.wrapper, controls, log)
}

function reminderPage() {
  const panel = item('div', '', 'tool')
  const form = item('form', '', 'dialog-fields')
  const title = field('Reminder')
  const when = field('Local date and time', '', 'datetime-local')
  title.input.required = when.input.required = true
  const rows = item('div', '')
  let editing
  function save(list) {
    storage.write('reminders', list)
    renderRows()
  }
  function renderRows() {
    rows.replaceChildren()
    for (const entry of storage.read('reminders', []).sort((a,b) => a.time - b.time)) {
      const row = item('div', '', 'tools')
      const change = fn => save(storage.read('reminders', []).map(r => r.id === entry.id ? fn(r) : r))
      row.append(item('span', new Date(entry.time).toLocaleString() + ' · ' + entry.title),
        button(entry.done ? 'Restore' : 'Done', () => change(r => ({ ...r, done: !r.done, seen: false })), 'new'),
        button('Edit', () => {
          editing = entry.id
          title.input.value = entry.title
          const date = new Date(entry.time)
          when.input.value = new Date(entry.time - date.getTimezoneOffset()*60000).toISOString().slice(0,16)
        }, 'new'),
        button('Delete', () => save(storage.read('reminders', []).filter(r => r.id !== entry.id)), 'new'))
      rows.append(row)
    }
  }
  form.append(title.wrapper, when.wrapper, item('button', 'Save reminder', 'new'))
  form.onsubmit = event => {
    event.preventDefault()
    if (!title.input.value.trim()) return
    save([...storage.read('reminders', []).filter(r => r.id !== editing),
      { id: editing || crypto.randomUUID(), time: new Date(when.input.value).getTime(), title: title.input.value.trim() }])
    editing = undefined
    form.reset()
  }
  panel.append(item('p', 'Reminders appear while FenixCLI is open. Overdue items appear on the next launch.'), form, rows)
  renderRows()
  dialog('Reminders', panel)
}
function checkReminders() {
  if ($('modal').open || busy) return
  const list = storage.read('reminders', [])
  const due = list.filter(entry => !entry.done && !entry.seen && entry.time <= Date.now())
  if (!due.length) return
  due.forEach(entry => { entry.seen = true })
  storage.write('reminders', list)
  dialog('Reminders', ...due.map(entry => item('p', entry.title)), button('Manage reminders', reminderPage, 'new'))
}
setInterval(checkReminders, 15000)
setTimeout(checkReminders, 1000)

function agentPage() {
  if (busy || !active) return status('Open a saved conversation first.')
  const parent = active.id
  const group = project
  const key = 'agents.' + parent
  const form = item('form', '', 'dialog-fields')
  const task = document.createElement('textarea')
  task.placeholder = 'Give the assistant an independent task'
  task.required = true
  const submit = item('button', 'Start assistant', 'new')
  const output = item('p', '')
  form.append(item('p', 'Uses ' + titleOf(selection.provider) + ' in a separate chat without parent history, attachments or tools.'), task, submit, output)
  for (const child of storage.read(key, []))
    form.append(button(child.title, () => { $('modal').close(); reopen(child.id).catch(report) }, 'option'))
  form.onsubmit = async event => {
    event.preventDefault()
    if (!task.value.trim()) return
    submit.disabled = true
    const request = { ...selection, text: task.value.trim(), options: { noHistory: true } }
    output.textContent = 'Starting…'
    try {
      let result = await call('send', request)
      if (result.review) {
        if (!await reviewRequest(result.review)) return
        result = await call('send', { ...request, id: result.chat.id, confirm: result.review.token })
      }
      storage.write(key, [result.chat, ...storage.read(key, [])])
      assignment[result.chat.id] = group
      storage.write('assignment', assignment)
      chats = await call('list')
      renderLibrary()
      if (form.isConnected && $('modal').open) $('modal').close()
      status(result.error || 'Assistant finished · ' + result.chat.title)
    } catch (error) { output.textContent = error.message; report(error) }
    finally { submit.disabled = false }
  }
  dialog('Assistants', form)
}
