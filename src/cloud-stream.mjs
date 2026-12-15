// Protocol adapters for the Linux clients shipped with Fenix. Only explicitly
// public events reach the desktop. Never forward raw JSON, stderr or thinking.
import fs from 'node:fs'
import path from 'node:path'
import { stripVTControlCharacters } from 'node:util'

export function validateAccess(provider, access = { mode: 'none' }) {
  if (!access || !['none','ask','auto','full','custom'].includes(access.mode))
    throw Error('Choose a valid permission mode.')
  if (access.mode === 'none') return { mode: 'none', workspace: null }
  if (provider === 'gemini' && access.mode !== 'full')
    throw Error('Gemini cannot ask for approval in this client. Use no tools, attach text or choose another provider.')
  if (!['codex','claude','claude2','gemini'].includes(provider))
    throw Error('This provider does not support workspace access.')
  let workspace
  try {
    if (!path.isAbsolute(access.workspace)) throw Error()
    workspace = fs.realpathSync(access.workspace)
    if (!fs.statSync(workspace).isDirectory()) throw Error()
  } catch { throw Error('Choose an available workspace folder.') }
  const { mode, commands, edits, network } = access
  if (mode !== 'custom') return { mode, workspace }
  if (![commands,edits,network].every(v => v === 'ask' || v === 'deny'))
    throw Error('Set commands, edits and network to ask or deny.')
  if (commands === 'ask' && (network !== 'ask' || edits !== 'ask'))
    throw Error('An approved shell command can edit files and use the network. Deny commands to restrict either action.')
  if (provider === 'codex' && !(commands === edits && edits === network))
    throw Error('Codex custom access supports read-only files (deny all three) or approval requests (ask for all three).')
  return { mode, workspace, commands, edits, network }
}

export function supportsCloudAttachment(provider, mime) {
  return ['codex','claude','claude2'].includes(provider) && ['image/png','image/jpeg','image/webp'].includes(mime)
}

function publicDetail(text) {
  if (typeof text !== 'string') return ''
  const clean = stripVTControlCharacters(text)
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/https?:\/\/[^\s<>"']*(?:oauth|signin|sign-in|login|authorize|deviceauth|[?&](?:code|token|key|state)=)[^\s<>"']*/gi, '[sign-in link]')
    .replace(/((?:one[- ]time|verification|device|login|sign[- ]in|authentication|security)\s+(?:code|password)|otp)\s*(?:is\s+|[:=]\s*)?[`"']?[\w-]{4,}/gi, '$1 [redacted]')
    .replace(/(-----BEGIN [^-]*PRIVATE KEY-----)[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, '[private key]')
    .replace(/(Bearer\s+|(?:api[_-]?key|token|password|secret|authorization|cookie)["']?\s*[:=]\s*["']?)[^\s"'&,]+/gi, '$1[redacted]')
    .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w-]{12,}|AIza[\w-]{30,})\b/g, '[redacted]')
  return clean.length > 6000 ? clean.slice(0,6000) + '\n[…]' : clean
}

function remaining(usedPercent) {
  return Number.isFinite(usedPercent) && usedPercent >= 0 && usedPercent <= 100
    ? Math.round((100 - usedPercent) * 100) / 100 : undefined
}
function tokens(n) { return Number.isSafeInteger(n) && n >= 0 ? n : undefined }

export function streamRequest({ provider, model, effort, prompt, access, cwd, attachments = [], onEvent = () => {}, approve, read }) {
  let total = 0
  for (const {mime,data} of attachments) {
    if (!supportsCloudAttachment(provider,mime)) throw Error('This account cannot receive that image format.')
    if (typeof data !== 'string' || !data || data.length > 7 * 1024 * 1024 ||
        Buffer.from(data,'base64').toString('base64') !== data) throw Error('Invalid image attachment.')
    const size = Buffer.byteLength(data,'base64')
    total += size
    if (size > 5 * 1024 * 1024 || total > 12 * 1024 * 1024) throw Error('Image attachments exceed the size limit.')
  }
  function emit(type, text) {
    if (typeof text === 'string' && text) onEvent({type, text:type === 'activity' ? publicDetail(text) : text})
  }
  function usage(values) {
    const fields = Object.entries(values).filter(([k,v]) => Number.isFinite(v) && (k !== 'limit' || v > 0))
    if (fields.length) onEvent({type:'usage', ...Object.fromEntries(fields)})
  }
  async function ask(tool, details) {
    if (!approve || !['ask','auto','custom'].includes(access.mode)) return false
    const description = JSON.stringify(details, null, 2).replace(/[\u202a-\u202e\u2066-\u2069]/g,
      c => '\\u' + c.charCodeAt(0).toString(16))
    if (description.length > 65536) {
      emit('activity', 'Denied an action too large to review safely.')
      return false
    }
    try { return (await approve({tool, description})) === true } catch { return false }
  }
  // Only these literal phases cross the boundary. Never relay compacted content.
  let phase, serial = 0
  const ids = new Map()
  function compact(next) {
    if (phase === next) return
    phase = next
    onEvent({type:'compaction', phase})
  }
  function tool(id, name, status, input, output) {
    if (id == null || !ids.has(id)) ids.set(id, ++serial)
    onEvent({type:'tool', key:ids.get(id), name:publicDetail(name).slice(0,64),
      status:publicDetail(status).slice(0,64), input:publicDetail(input), output:publicDetail(output)})
  }
  const options = { model, effort, prompt, access, cwd, attachments, emit, usage, ask, compact, tool, read }
  if (provider === 'codex') return codex(options)
  if (provider === 'gemini') return gemini(options)
  return claude(options)
}

function claude({model,effort,prompt,access,cwd,attachments,emit,usage,ask,compact,tool}) {
  const full = access.mode === 'full', none = access.mode === 'none'
  const interactive = !full && !none
  const tools = none ? [] : ['Read','Glob','Grep']
  if (!none && access.edits !== 'deny') tools.push('Edit','Write')
  if (!none && access.commands !== 'deny') tools.push('Bash')
  if (!none && access.network !== 'deny') tools.push('WebSearch','WebFetch')
  const review = tools.filter(t => !['Read','Glob','Grep'].includes(t) &&
    !(access.mode === 'auto' && ['Edit','Write'].includes(t)))
  const settings = {disableAllHooks:true, permissions:{ask:interactive ? review : []}}
  const args = ['--print','--input-format','stream-json','--output-format','stream-json',
    '--verbose','--include-partial-messages','--no-session-persistence','--model',model,
    '--tools',tools.join(','),'--strict-mcp-config','--disable-slash-commands',
    '--setting-sources','','--settings',JSON.stringify(settings),
    '--permission-prompts',interactive ? 'host' : 'none']
  if (!full) args.push('--restricted')
  if (full) args.push('--dangerously-skip-permissions')
  if (interactive) args.push('--permission-mode',access.mode === 'auto' ? 'acceptEdits' : 'manual',
    '--permission-prompt-tool','stdio')
  if (effort !== 'default') args.push('--effort',effort)
  const content = [{type:'text',text:prompt}, ...attachments.map(({mime,data}) =>
    ({type:'image',source:{type:'base64',media_type:mime,data}}))]
  const pending = new Map()
  let partial = false, lastUsage, lastModel
  function context(u) {
    if (tokens(u?.input_tokens) === undefined) return
    const parts = [u.input_tokens,u.cache_read_input_tokens ?? 0,u.cache_creation_input_tokens ?? 0,u.output_tokens ?? 0]
    if (parts.every(n => tokens(n) !== undefined)) usage({used:parts.reduce((a,b) => a+b,0)})
  }
  return {
    args, cwd: access.workspace || cwd,
    start(send, close) {
      send({type:'user',message:{role:'user',content}})
      if (!interactive) close()
    },
    async event(e,{send,finish,failure}) {
      if (e.type === 'system' && e.subtype === 'status' && e.status === 'compacting') {
        compact('started')
      } else if (e.type === 'system' && e.subtype === 'compact_boundary') {
        compact('completed')
      } else if (e.type === 'control_request') {
        const {tool_name:tool,input} = e.request || {}
        const allow = interactive && e.request?.subtype === 'can_use_tool' && tools.includes(tool) &&
          input && typeof input === 'object' && await ask(tool, {workspace:access.workspace,input})
        send({type:'control_response',response:{subtype:'success',request_id:e.request_id,response:allow
          ? {behavior:'allow',updatedInput:input} : {behavior:'deny',message:'Fenix declined this action.'}}})
      } else if (e.type === 'stream_event') {
        const ev = e.event
        if (ev?.type === 'message_start') {
          partial = false
          lastUsage = ev.message?.usage
          context(lastUsage)
        }
        if (ev?.type === 'message_delta') {
          lastUsage = {...lastUsage,...ev.usage}
          context(lastUsage)
        }
        if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
          partial = true
          emit('text',ev.delta.text)
        }
      } else if (e.type === 'assistant') {
        if (e.error) return
        lastModel = e.message?.model
        context(e.message?.usage)
        for (const block of e.message?.content || []) {
          if (block.type === 'text' && !partial) emit('text',block.text)
          if (block.type !== 'tool_use' || !tools.includes(block.name)) continue
          const input = block.input || {}
          const value = input.command || input.file_path || input.pattern || input.url || input.query || ''
          pending.set(block.id,{name:block.name,value})
          tool(block.id,block.name,'requested',value)
        }
      } else if (e.type === 'user' && Array.isArray(e.message?.content)) {
        for (const block of e.message.content) {
          if (block.type !== 'tool_result' || !pending.has(block.tool_use_id)) continue
          const {name,value} = pending.get(block.tool_use_id)
          pending.delete(block.tool_use_id)
          const output = Array.isArray(block.content) ? block.content.filter(b => b.type === 'text').map(b => b.text).join('\n') : block.content
          // Never duplicate entire file reads in the activity history.
          tool(block.tool_use_id,name,block.is_error ? 'failed or denied' : 'completed',value,
            name === 'Bash' ? output : '')
        }
      } else if (e.type === 'rate_limit_event') {
        const {rateLimitType,utilization} = e.rate_limit_info || {}
        const field = {five_hour:'fiveHour',seven_day:'weekly'}[rateLimitType]
        if (field && Number.isFinite(utilization)) usage({[field]:remaining(utilization * 100)})
      } else if (e.type === 'result') {
        if (e.is_error || (e.subtype && e.subtype !== 'success')) throw failure(String(e.result))
        const models = e.modelUsage || {}
        const current = models[lastModel] || models[model] || (Object.keys(models).length === 1 ? Object.values(models)[0] : null)
        usage({limit:tokens(current?.contextWindow)})
        finish(e.result)
      }
    }
  }
}

function gemini({model,effort,prompt,access,cwd,emit,usage,tool}) {
  const full = access.mode === 'full'
  const commands = new Map()
  const args = ['--input-format','stream-json','--output-format','stream-json','--disable-slash-commands',
    '--print-timeout=850s','--mode',full ? 'auto' : 'plan','--model',model+'-'+effort]
  if (full) args.push('--dangerously-skip-permissions')
  else args.push('--settings',JSON.stringify({toolPermission:'strict',permissions:{deny:[
    'read_file(*)','write_file(*)','read_url(*)','execute_url(*)','command(*)','mcp(*)'
  ]}}))
  return {
    args,cwd:access.workspace || cwd,
    start(send,close) { send({event:'user',message:{content:prompt}}); close() },
    event(e,{finish,failure}) {
      if (e.event === 'step_update') {
        const step = e.step_update || {}
        if (step.step_type === 'agent_response') emit('text',step.text_delta)
        if (step.step_type === 'tool') {
          const info = step.tool_info || {}
          const name = info.name || step.tool_name || 'Tool'
          const id = Number.isSafeInteger(step.step_index) ? step.step_index : undefined
          const command = info.parameters?.CommandLine || info.parameters?.command || commands.get(id)
          if (id !== undefined && typeof command === 'string') commands.set(id,command)
          const status = info.error ? 'failed' : step.state || 'requested'
          if (typeof command === 'string') tool(id,'Shell',status,command,/command/i.test(name) ? info.output : '')
          else emit('activity',name + ' · ' + status)
        }
        // A session's cumulative usage is not a measure of its context window.
        usage({used:tokens(step.usage?.context_tokens),limit:tokens(step.usage?.context_window)})
      } else if (e.event === 'result') {
        if (e.result?.status !== 'SUCCESS') throw failure(JSON.stringify(e.result?.error || ''))
        finish(e.result.response)
      }
    }
  }
}

// The custom read-only profile has no shell. Its one dynamic tool reads bounded
// regular files or lists a folder. Resolve links and check the opened descriptor
// too, so replacing an ancestor during open cannot expose another directory.
const readTool = {type:'function',name:'project_read',description:
  'List a workspace directory or read a UTF-8 workspace file. Use a relative path, starting with ".".',
  inputSchema:{type:'object',properties:{path:{type:'string'}},required:['path'],additionalProperties:false}}
export function projectRead(workspace, name) {
  if (typeof name !== 'string' || path.isAbsolute(name) || name.includes(':') || name.includes('\0')) throw Error('Use a relative path.')
  const resolve = file => {
    const target = fs.realpathSync.native(file)
    const rel = path.relative(workspace,target)
    if (path.isAbsolute(rel) || rel === '..' || rel.startsWith('..'+path.sep)) throw Error('Outside the workspace.')
    return target
  }
  const target = resolve(path.resolve(workspace,name))
  const initial = fs.statSync(target,{bigint:true})
  const verify = stat => {
    if (initial.dev !== stat.dev || initial.ino !== stat.ino || resolve(target) !== target)
      throw Error('Workspace entry changed.')
  }
  if (initial.isDirectory()) {
    const entries = fs.readdirSync(target).slice(0,1000)
    verify(fs.statSync(target,{bigint:true}))
    return JSON.stringify(entries).slice(0,65536)
  }
  if (!initial.isFile() || initial.nlink !== 1n || initial.size > 262144n) throw Error('Unsupported file.')
  const fd = fs.openSync(target,fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    verify(fs.fstatSync(fd,{bigint:true}))
    const buf = Buffer.alloc(Number(initial.size))
    const text = buf.toString('utf8',0,fs.readSync(fd,buf))
    if (text.includes('\0')) throw Error('Binary file.')
    return text
  } finally { fs.closeSync(fd) }
}

function codex({model,effort,prompt,access,cwd,attachments,emit,usage,ask,compact,tool,read=projectRead}) {
  const full = access.mode === 'full', auto = access.mode === 'auto'
  const readOnly = access.mode === 'custom' && access.commands === 'deny'
  const isolated = access.mode === 'none' || readOnly
  const disabled = ['apps','plugins','image_generation','hooks','multi_agent']
  if (isolated) disabled.push('shell_tool','unified_exec','view_image')
  const args = ['app-server','--listen','stdio://','-c','forced_login_method="chatgpt"',
    '-c','web_search="disabled"', '-c','mcp_servers={}', ...disabled.flatMap(k => ['--disable',k])]
  const thread = {
    model, cwd:isolated ? cwd : access.workspace, ephemeral:true, approvalsReviewer:'user',
    approvalPolicy:full || isolated ? 'never' : auto ? 'on-request' : 'untrusted',
    sandbox:full ? 'danger-full-access' : auto ? 'workspace-write' : 'read-only',
    config:{sandbox_workspace_write:{network_access:false}},
    ...(isolated ? {environments:[]} : {}),
    ...(readOnly ? {dynamicTools:[readTool]} : {})
  }
  const input = [{type:'text',text:prompt,text_elements:[]}, ...attachments.map(({mime,data}) =>
    ({type:'image',url:'data:'+mime+';base64,'+data}))]
  const items = new Map(), summaries = new Set(), changes = new Map()
  let threadId, finalText
  function limits(snapshot) {
    const fields = {}
    for (const window of [snapshot?.primary,snapshot?.secondary]) {
      if (window?.windowDurationMins === 300) fields.fiveHour = remaining(window.usedPercent)
      if (window?.windowDurationMins === 10080) fields.weekly = remaining(window.usedPercent)
    }
    usage(fields)
  }
  return {
    args, cwd,
    start(send) {
      send({id:1,method:'initialize',params:{clientInfo:{name:'fenix_cli',title:'FenixCLI',version:'1.0.0'},
        capabilities:{experimentalApi:true}}})
    },
    async event(e,{send,finish,failure}) {
      const p = e.params || {}
      if (!e.method && e.id != null) {
        if (e.id === 2) { limits(e.result?.rateLimits); return }
        if (e.error) throw failure(e.error.message || '')
        if (e.id === 1) {
          send({method:'initialized'})
          send({id:2,method:'account/rateLimits/read',params:{}})
          send({id:3,method:'thread/start',params:thread})
        } else if (e.id === 3) {
          threadId = e.result?.thread?.id
          if (!threadId) throw failure('')
          send({id:4,method:'turn/start',params:{threadId,input,summary:'auto',
            ...(effort === 'default' ? {} : {effort})}})
        }
        return
      }
      if (e.id != null) {
        const reply = result => send({id:e.id,result})
        const current = !!threadId && p.threadId === threadId
        if (e.method === 'item/tool/call') {
          let success = false, text = 'File unavailable, too large, or outside the workspace.'
          if (current && readOnly && p.tool === readTool.name && typeof p.arguments?.path === 'string') {
            try { text = read(access.workspace,p.arguments.path); success = true } catch {}
            tool(e.id,'Read',success ? 'completed' : 'failed',p.arguments.path)
          }
          return reply({success,contentItems:[{type:'inputText',text}]})
        }
        if (e.method === 'item/commandExecution/requestApproval') {
          const allow = current && !isolated && !!(p.command || p.networkApprovalContext) &&
            await ask('Command (may run outside the sandbox)',{command:p.command,cwd:p.cwd,
              network:p.networkApprovalContext,reason:p.reason})
          return reply({decision:allow ? 'accept' : 'decline'})
        }
        if (e.method === 'item/fileChange/requestApproval') {
          const files = changes.get(p.itemId)
          const allow = current && !isolated && !!files?.length &&
            await ask('Edit files',{files,grantRoot:p.grantRoot,reason:p.reason})
          return reply({decision:allow ? 'accept' : 'decline'})
        }
        // No standing grants, permission expansions, MCP prompts or remote tools.
        if (e.method === 'item/permissions/requestApproval') return reply({permissions:{},scope:'turn'})
        return send({id:e.id,error:{code:-32601,message:'Unsupported request'}})
      }
      if (e.method === 'account/rateLimits/updated') { limits(p.rateLimits); return }
      if (!threadId || p.threadId !== threadId) return
      if (e.method === 'thread/compacted') {
        compact('completed')
      } else if (e.method === 'thread/tokenUsage/updated') {
        usage({used:tokens(p.tokenUsage?.last?.totalTokens),limit:tokens(p.tokenUsage?.modelContextWindow)})
      } else if (e.method === 'item/agentMessage/delta' && typeof p.delta === 'string') {
        items.set(p.itemId,(items.get(p.itemId) || '') + p.delta)
        emit('text',p.delta)
      } else if (e.method === 'item/reasoning/summaryTextDelta') {
        summaries.add(p.itemId)
        emit('summary',p.delta)
      } else if (e.method === 'item/started' || e.method === 'item/completed') {
        const done = e.method === 'item/completed', item = p.item || {}
        if (item.type === 'agentMessage' && done) {
          if (!items.has(item.id)) emit('text',item.text)
          if (item.phase !== 'commentary') finalText = item.text || items.get(item.id)
        } else if (item.type === 'reasoning' && done && !summaries.has(item.id) && Array.isArray(item.summary)) {
          emit('summary',item.summary.join('\n'))
        } else if (item.type === 'contextCompaction') {
          compact(done ? 'completed' : 'started')
        } else if (item.type === 'commandExecution') {
          const status = done && Number.isInteger(item.exitCode) ? 'Exit ' + item.exitCode : item.status
          tool(item.id,'Shell',status || (done ? 'finished' : 'requested'),item.command,done ? item.aggregatedOutput : '')
        } else if (item.type === 'fileChange' && Array.isArray(item.changes)) {
          changes.set(item.id,item.changes)
          tool(item.id,'Files',done ? item.status : 'requested',item.changes.map(c => c.path).join('\n'),
            item.changes.map(c => c.diff).filter(Boolean).join('\n'))
        } else if (item.type === 'imageView') emit('activity','View image · ' + item.path)
        else if (item.type === 'webSearch') emit('activity','Search · ' + item.query)
        else if (item.type === 'plan' && done) emit('summary',item.text)
      } else if (e.method === 'turn/completed') {
        if (p.turn?.status !== 'completed') throw failure(p.turn?.error?.message || '')
        finish(finalText)
      }
    }
  }
}

