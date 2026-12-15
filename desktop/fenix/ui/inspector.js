let inspectorVersion = 0

function copyPlain(text) {
  const box = document.createElement('textarea')
  box.value = text
  const host = $('modal').open ? $('modal') : document.body
  host.append(box)
  box.select()
  document.execCommand('copy')
  box.remove()
}

function toggleInspector() {
  $('inspector').hidden = !$('inspector').hidden
  $('layout').classList.toggle('inspecting', !$('inspector').hidden)
  if (!$('inspector').hidden) drawInspector().catch(report)
}

async function drawInspector() {
  const version = ++inspectorVersion
  const target = $('inspector')
  const id = active?.id
  const top = item('div','','inspect-top')
  top.append(item('strong','Conversation details'), button('×',toggleInspector,'icon'))
  target.replaceChildren(top,item('p',project + ' · ' + titleOf(selection.provider)))
  function section(title) {
    const node = item('section','')
    node.append(item('strong',title))
    target.append(node)
    return node
  }
  const repo = section('Repository')
  const folder = field('Local working folder', delivery.workspace || storage.read('working.' + id,''))
  const changes = item('div','')
  async function inspect() {
    const path = folder.input.value.trim()
    if (!path) return
    changes.replaceChildren(item('small','Reading changes…'))
    try {
      const result = await call('repository',{text:path})
      storage.write('working.' + id,path)
      changes.replaceChildren(item('p',result.branch + ' · ' + result.changes.length + ' changes'))
      for (const change of result.changes) {
        changes.append(button([change.status, change.name, change.stat].join(' '),async () => {
          const panel = item('div','','tool')
          dialog(change.name,panel)
          try {
            const diff = await call('repository',{text:path,options:{file:change.name}})
            panel.append(item('pre',diff),button('Copy patch',()=>copyPlain(diff),'new'))
          } catch (error) { panel.textContent = error.message }
        },'option'))
      }
    } catch (error) { changes.textContent = error.message }
  }
  repo.append(folder.wrapper,button('Refresh changes',inspect,'option'),
    button('Open commands',()=>openTerminal('commands',folder.input.value.trim()).catch(report),'option'),changes)
  if (folder.input.value) void inspect()
  const branches = section('Conversation branches')
  if (id) {
    const parent = chats.find(row => row.id === id)?.parent
    for (const row of chats.filter(row => row.parent === id || row.id === parent))
      branches.append(button((row.id === parent ? 'Parent · ' : '') + row.title,()=>reopen(row.id).catch(report),'option'))
  }
  if (branches.childElementCount === 1) branches.append(item('p','No branches'))
  const revisions = section('Code revisions')
  const files = section('Conversation files')
  files.append(button('Add sources',()=>$('access').click(),'option'))
  const agents = section('Assistants')
  agents.append(button('Start assistant',agentPage,'option'))
  for (const child of storage.read('agents.'+id,[]))
    agents.append(button(child.title,()=>reopen(child.id).catch(report),'option'))
  if (!id) return
  const [data,rows] = await Promise.all([call('project',{options:{action:'list'}}),call('files')])
  if (version !== inspectorVersion) return
  for (const row of data.projects.filter(p => p.chat === id))
    revisions.append(button(row.title + ' · ' + new Date(row.created).toLocaleString(), async () => {
      if (!discard()) return
      await openEditor()
      await editAction(()=>refreshEditor(row.id))
    },'option'))
  if (revisions.childElementCount === 1) revisions.append(item('p','No saved revisions'))
  for (const row of rows.filter(record => record.id === id))
    files.append(button(row.name,()=>restoreAttachment(row).catch(report),'option'))
}

async function restoreAttachment(row) {
  const data = await call('restore',{id:row.sha256})
  const bytes = typeof Uint8Array.fromBase64 === 'function' ? Uint8Array.fromBase64(data) :
    Uint8Array.from(atob(data),c=>c.charCodeAt(0))
  const panel = item('div','','tool')
  if (/\.(?:js|ts|txt|md|json|csv|cpp|py|ino|css|html|xml|h|ini)$/i.test(row.name))
    panel.append(item('pre',new TextDecoder().decode(bytes.slice(0,65536))))
  if (/\.(?:jpg|jpeg|png|gif|webp)$/i.test(row.name)) {
    const image = new Image()
    image.alt = row.name
    image.src = URL.createObjectURL(new Blob([bytes]))
    image.onload = image.onerror = () => URL.revokeObjectURL(image.src)
    image.style.maxWidth = '100%'
    panel.append(image)
  }
  panel.append(item('small',bytes.length + ' bytes · SHA-256 ' + row.sha256),
    button('Save a copy',()=>download(new Blob([bytes]),row.name),'new'))
  dialog(row.name,panel)
}
