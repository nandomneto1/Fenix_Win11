// Clients for an optional local llama.cpp server and the opt-in xAI API.
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { localStream, reportContext } from './chat-events.mjs'

export const isCompatModel = m => typeof m === 'string' && /^(llamacpp|grok):\/\//.test(m)
export const defaultGrokModel = 'grok-4'
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9_.:\/-]{0,126}$/

export function llamaEndpoint(env = process.env) {
  const base = (env.NMN_LLAMA_URL || 'http://127.0.0.1:8080/v1').replace(/\/+$/, '')
  const u = new URL(base)
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) throw Error('The llamacpp provider only talks to this computer (127.0.0.1). Use another provider for remote servers.')
  return base
}
function llamaKey(env = process.env) {
  const file = env.NMN_LLAMA_KEY_FILE
  if (!file) return null
  try { return fs.readFileSync(file, 'utf8').trim() || null } catch (e) {
    if (e.code === 'ENOENT') return null
    if (e.code === 'EACCES') throw Error('Cannot read ' + file + '. Check the file permissions.')
    throw e
  }
}
export function grokAllowed(env = process.env) {
  return env.ISSUEWORK_GROK === '1'
}
export function compatRequest(model, { messages, maxTokens = 1024, temperature = 0, schema, plainText = false }) {
  const [kind, name] = model.split('://')
  if (!MODEL_NAME.test(name)) throw Error('Invalid ' + kind + ' model name')
  if (!Array.isArray(messages) || !messages.length) throw Error('Expected chat messages')
  const body = { model: name, messages: messages.map(({ role, content }) => ({ role, content })), max_tokens: maxTokens, temperature, stream: false }
  if (kind === 'llamacpp' && schema) body.response_format = { type: 'json_object', schema }
  else if (!plainText) body.response_format = { type: 'json_object' }
  return { kind, body }
}
export async function compatChat(model, options, env = process.env, fetchImpl = fetch) {
  const { kind, body } = compatRequest(model, options)
  let url, headers = { 'content-type': 'application/json' }
  if (kind === 'llamacpp') {
    url = llamaEndpoint(env) + '/chat/completions'
    const key = llamaKey(env); if (key) headers.authorization = 'Bearer ' + key
    if (options.stream && options.plainText && !body.response_format) {
      body.stream = true
      body.stream_options = { include_usage: true }
    }
  } else {
    if (!grokAllowed(env)) throw Error('Grok is off. Opt in for this run with ISSUEWORK_GROK=1 (selected context is sent to api.x.ai).')
    if (!env.XAI_API_KEY?.trim()) throw Error('Set XAI_API_KEY for this process to use the official xAI API')
    url = 'https://api.x.ai/v1/chat/completions'; headers.authorization = 'Bearer ' + env.XAI_API_KEY.trim()
  }
  const wire = JSON.stringify(body)
  const requestSha256 = createHash('sha256').update(wire).digest('hex')
  const start = performance.now()
  const timeout = AbortSignal.timeout(240000)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  const response = await fetchImpl(url, { method: 'POST', redirect: 'error', headers, body: wire, signal })
  if (!response.ok) { await response.body?.cancel?.(); throw Object.assign(Error(kind + ' returned HTTP ' + response.status), { code: kind + '-http', status: response.status, requestSha256 }) }
  const result = body.stream && response.headers?.get('content-type')?.includes('text/event-stream')
    ? await localStream(response, 'llamacpp', options.onEvent)
    : await response.json()
  const choice = result.choices?.[0], u = result.usage ?? {}
  if (body.stream && options.onEvent) {
    let limit
    try {
      const info = await fetchImpl(new URL('/props', url), {
        headers, redirect: 'error', signal: AbortSignal.timeout(1200)
      })
      if (info.ok) limit = (await info.json()).default_generation_settings?.n_ctx
    } catch {} // Older servers may not report the active window.
    reportContext(options.onEvent, u.prompt_tokens, u.completion_tokens, limit)
  }
  const usage = { model: result.model ?? body.model, inputTokens: u.prompt_tokens ?? 0, outputTokens: u.completion_tokens ?? 0, serverMs: Math.round(performance.now() - start),
    tokensPerSecond: result.timings?.predicted_per_second ?? null }
  const truncated = choice?.finish_reason === 'length'
  // Only local free-form chat can use a fragment. JSON proposals must be complete.
  if (truncated && !(kind === 'llamacpp' && options.plainText && !body.response_format)) {
    throw Object.assign(Error(kind + ' answer was cut at the output limit'), { code: 'incomplete', usage })
  }
  if (typeof choice?.message?.content !== 'string' || !choice.message.content.trim()) throw Object.assign(Error(kind + ' returned no answer'), { code: 'incomplete', usage })
  return { content: choice.message.content, model: usage.model, usage, requestSha256,
    ...(options.verifyModel && { reportedModel: result.model }), ...(truncated && { truncated }) }
}
