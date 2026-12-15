const consoles = new Map()
const dock = $('dock')
let currentConsole
const terminalFolder = $('terminal-folder')

function sendInput(id, text, options) {
  return call('pty', { id, text, options })
}
function resizeTerminal() {
  if (dock.hidden || !currentConsole) return
  const tab = consoles.get(currentConsole)
  if (tab && !tab.box.hidden) tab.fit.fit()
}
new ResizeObserver(resizeTerminal).observe(dock)
function collapseDock() {
  dock.hidden = true
  $('message').focus()
}
async function openTerminal(id = 'powershell', cwd, restart = false, provider) {
  if (restart && consoles.get(id)?.running && !confirm('Stop this session and its running processes?')) return
  dock.hidden = false
  $('shell-type').value = id
  currentConsole = id
  $('command-panel').hidden = id !== 'commands'
  for (const [name, tab] of consoles) tab.box.hidden = name !== id
  if (id === 'commands') return showCommands(cwd)
  let tab = consoles.get(id)
  if (!tab) {
    const box = item('div', '', 'terminal-screen')
    dock.append(box)
    const term = new Terminal({
      fontFamily: 'Cascadia Mono, Consolas, monospace', fontSize: 14, cursorBlink: true,
      theme: { background: '#151515', foreground: '#eeeeee', cursor: '#ffac61' },
      allowProposedApi: false, scrollback: 5000
    })
    const fit = new FitAddon.FitAddon()
    term.loadAddon(fit)
    box.addEventListener('paste', event => {
      const text = event.clipboardData.getData('text/plain')
      if (/[\r\n]/.test(text) && !confirm('Paste multiple lines into the active terminal? This can execute commands.')) {
        event.preventDefault()
        event.stopImmediatePropagation()
      }
    }, true)
    term.open(box)
    tab = { box, term, fit }
    consoles.set(id, tab)
    term.onData(data => { if (tab.running) sendInput(id, data).catch(report) })
    term.onResize(({ cols, rows }) => {
      if (tab.running) sendInput(id, '', { action: 'resize', cols, rows }).catch(report)
    })
    term.attachCustomKeyEventHandler(event => {
      if (event.ctrlKey && event.key.toLowerCase() === 'j') return false
      if (event.ctrlKey && event.key.toLowerCase() === 'c' && term.hasSelection()) {
        if (event.type === 'keydown') document.execCommand('copy')
        return false
      }
      return true
    })
  }
  if (provider) tab.provider = provider
  tab.fit.fit()
  if (!tab.running || restart) {
    tab.term.reset()
    tab.running = true
    try {
      tab.cwd = await sendInput(id, '', { action: 'start', cols: tab.term.cols, rows: tab.term.rows, cwd, provider: tab.provider })
    } catch (error) {
      tab.running = false
      tab.term.writeln(error.message)
    }
  }
  if (currentConsole === id) {
    terminalFolder.value = tab.cwd || ''
    tab.term.focus()
  }
}
chrome.webview.addEventListener('message', ({ data }) => {
  const tab = consoles.get(data.terminal)
  if (!tab) return
  if (data.ended) tab.running = false
  tab.term.write(data.data)
})
$('shell-type').onchange = e => openTerminal(e.target.value).catch(report)
$('fold').onclick = collapseDock
$('restart').onclick = () => openTerminal(currentConsole, terminalFolder.value, true).catch(report)
$('stop-shell').onclick = () => {
  if (currentConsole === 'commands') return cancelCommand()
  if (confirm('End this terminal session?')) {
    const tab = consoles.get(currentConsole)
    tab.running = false
    sendInput(currentConsole, '', { action: 'stop' }).catch(report)
    tab.term.writeln('\r\n[Stopped]')
  }
}
$('grow').onclick = () => dock.classList.toggle('large')
$('terminal').onclick = () => dock.hidden ? openTerminal(currentConsole || 'commands').catch(report) : collapseDock()

let commandLive
function commandRow(row) {
  const block = item('details', '')
  const header = item('summary', row.status + ' · ' + row.input)
  const output = item('pre', row.output)
  function copy(text) {
    const field = document.createElement('textarea')
    field.value = text
    block.append(field)
    field.select()
    document.execCommand('copy')
    field.remove()
  }
  block.append(header, item('small', row.cwd + ' · ' + row.time), output,
    button('Copy command', () => copy(row.input)), button('Copy output', () => copy(output.textContent)))
  return block
}
async function showCommands(cwd) {
  terminalFolder.value = cwd || storage.read('working.' + active?.id, '')
  $('command-text').focus()
  if (commandLive) return
  const rows = await call('local-command', { id: active?.id, options: { action: 'history' } })
  $('command-log').replaceChildren(...rows.map(commandRow))
}
function cancelCommand() {
  call('local-command', { options: { action: 'stop' } }).catch(report)
}
chrome.webview.addEventListener('message', ({ data }) => {
  if (commandLive && data.commandOutput) commandLive.textContent += data.commandOutput
})
$('command-form').onsubmit = async event => {
  event.preventDefault()
  if (commandLive) return
  const text = $('command-text').value
  const cwd = terminalFolder.value.trim()
  const id = active?.id
  const save = !$('private-command').checked && !!id
  if (save) storage.write('working.' + id, cwd)
  $('command-run').disabled = true
  const live = commandLive = item('pre', '')
  $('command-log').prepend(live)
  $('command-text').value = ''
  try {
    const row = await call('local-command', { id, text, options: { cwd, save } })
    const block = commandRow(row)
    block.open = true
    live.replaceWith(block)
  } catch (error) { live.textContent = error.message }
  finally {
    commandLive = null
    $('command-run').disabled = false
    if (active?.id !== id) $('command-log').replaceChildren()
  }
}

$('toolbox').onclick = () => toolsPage('commands','Issuework tools')
