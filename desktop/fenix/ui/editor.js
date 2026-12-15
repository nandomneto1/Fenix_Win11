const code = $('source-code')
const folders = $('projects-code')
const names = $('source-name')
const editor = $('editor')
const main = document.querySelector('main')
let library, opened, filename, original, revision, lineEnding, working
const dirty = () => opened && code.value !== original
const discard = () => !dirty() || confirm('Discard unsaved changes in ' + filename + '?')
const api = (action, options = {}, text) => call('project', { id: opened?.id, text, options: { action, ...options } })

function codeLog(text) {
  $('code-output').hidden = !text
  $('code-output').textContent = text
}
async function editAction(fn) {
  if (working) return
  working = true
  editor.inert = true
  try { await fn() } catch (error) { codeLog(error.message) }
  finally { working = false; editor.inert = false }
}
function closeEditor() {
  document.querySelector('.heading strong').textContent = 'Chat'
  editor.hidden = true
  main.hidden = false
  $('message').focus()
}
function describe() {
  $('save-code').disabled = !dirty()
  $('code-info').textContent = opened ? (dirty() ? 'Modified · ' : '') +
    (library.boards[opened.board] || filename) + ' · ' + code.value.split('\n').length + ' lines' : ''
  $('code-info').title = opened?.dir || ''
  const count = code.value.split('\n').length
  if (Number($('numbers').dataset.count) !== count) {
    $('numbers').dataset.count = count
    $('numbers').textContent = count > 50000 ? '' : Array.from({length:count}, (_,i) => i+1).join('\n')
  }
}
async function selectSource(project,file) {
  const result = await call('project',{ id:project.id, options:{action:'read', file} })
  opened = project
  filename = file
  storage.write('lastCode',project.id)
  folders.value = project.id
  names.replaceChildren(...project.files.map(n => new Option(n,n)))
  names.value = file
  lineEnding = result.text.includes('\r\n') ? '\r\n' : '\n'
  code.value = result.text
  code.scrollTop = 0
  original = code.value
  revision = result.revision
  $('empty-code').hidden = true
  $('source-grid').hidden = false
  $('file-tools').hidden = false
  $('external-code').disabled = $('project-shell').disabled = false
  $('board-switch').hidden = false
  $('build-code').hidden = $('test-code').hidden = !opened.board
  codeLog(project.files.some(n => n.startsWith('platformio.ini.review')) ? 'Review the inactive configuration and the selected board before building.' : '')
  describe()
}
async function refreshEditor(preferred) {
  library = await api('list')
  folders.replaceChildren(...library.projects.map(p => new Option(p.title + ' · ' + new Date(p.created).toLocaleString(),p.id)))
  const selected = library.projects.find(p => p.id === preferred) || library.projects[0]
  if (selected) await selectSource(selected,selected.entry)
  else {
    $('file-tools').hidden = $('board-switch').hidden = $('build-code').hidden = $('test-code').hidden = true
    $('external-code').disabled = $('project-shell').disabled = true
  }
}
async function openEditor(reply) {
  document.querySelector('.heading strong').textContent = 'Code'
  editor.hidden = false
  main.hidden = true
  if (!library || !opened) await editAction(() => refreshEditor(storage.read('lastCode','')))
  if (reply && !working) projectDialog('reply',reply)
}
function projectDialog(mode, reply) {
  const form = item('form','','dialog-fields')
  const label = field(mode === 'file' ? 'Relative source path' : 'Project title',
    mode === 'file' ? '' : reply?.title || (mode === 'board' ? opened?.title || '' : ''))
  const boards = document.createElement('select')
  if (mode !== 'board') boards.append(new Option(reply ? 'Source project' : 'Python',''))
  for (const [id,title] of Object.entries(library.boards)) boards.append(new Option(title,id))
  if (mode === 'board' && opened?.board) boards.value = opened.board
  const base = document.createElement('select')
  base.append(new Option('New project',''))
  for (const p of library.projects) base.append(new Option('New revision of ' + p.title,p.id))
  if (reply) {
    const prior = library.projects.find(p => p.chat === reply.chat)
    if (prior) base.value = prior.id
    form.append(base)
  }
  form.append(label.wrapper)
  if (mode !== 'file') form.append(boards)
  form.append(item('p','Creates a new version. Existing files stay in the previous version.'),item('button','Create','new'))
  form.onsubmit = event => {
    event.preventDefault()
    if (dirty()) return alert('Save or reload the current file first.')
    $('modal').close()
    editAction(async () => {
      if (mode === 'file' && !label.input.value.trim()) throw Error('Enter a filename.')
      const result = await api('create',mode === 'file' ? { previous:opened.id, extra:label.input.value.trim() } : {
        ...reply, previous:mode === 'board' && opened ? opened.id : base.value || undefined,
        title:label.input.value.trim(), board:boards.value || undefined
      })
      await refreshEditor(result.id)
    })
  }
  dialog(({ board:'Choose board', file:'Add source file', reply:'Import reply' })[mode] || 'New project',form)
}
folders.onchange = () => {
  const next = library.projects.find(p => p.id === folders.value)
  folders.value = opened.id
  if (discard()) editAction(() => selectSource(next,next.entry))
}
names.onchange = () => {
  const next = names.value
  names.value = filename
  if (discard()) editAction(() => selectSource(opened,next))
}
code.oninput = describe
code.onscroll = () => { $('numbers').scrollTop = code.scrollTop }
code.onkeydown = event => {
  if (event.key === 'Tab' && !event.shiftKey) {
    event.preventDefault()
    document.execCommand('insertText',false,'    ')
  }
}
document.addEventListener('keydown', event => {
  if (!editor.hidden && event.ctrlKey && event.key.toLowerCase() === 's') {
    event.preventDefault()
    if (!$('modal').open) $('save-code').click()
  }
})
$('save-code').onclick = () => editAction(async () => {
  const saved = await api('save',{file:filename,revision},code.value.replaceAll('\n',lineEnding))
  revision = saved.revision
  original = code.value
  describe()
  codeLog('Saved ' + filename)
})
$('reload-code').onclick = () => { if (discard()) editAction(() => selectSource(opened,filename)) }
$('create-project').onclick = () => projectDialog('new')
$('new-source').onclick = () => projectDialog('file')
$('board-switch').onclick = $('start-board').onclick = () => projectDialog('board')
$('back-chat').onclick = closeEditor
$('external-code').onclick = () => editAction(async () => {
  if (dirty()) return codeLog('Save changes before opening VS Code.')
  await api('vscode')
})
$('project-shell').onclick = () => openTerminal('powershell',opened.dir,true).catch(report)
$('import-code').onclick = () => recordsPage('code','Saved replies').catch(report)
for (const [id, tests] of [['build-code',false],['test-code',true]]) {
  $(id).onclick = () => editAction(async () => {
    if (dirty()) return codeLog('Save changes first.')
    if (!confirm('Compile this trusted project? PlatformIO may run scripts and download packages. No upload is requested.')) return
    codeLog('Compiling…')
    codeLog(await call('build',{ text:opened.dir,options:{ tests } }) || 'Finished.')
  })
}
window.addEventListener('focus', () => {
  if (!editor.hidden && opened && !dirty() && !working && !$('modal').open)
    editAction(async () => {
      const result = await api('read',{file:filename})
      if (result.revision !== revision) await selectSource(opened,filename)
    })
})
