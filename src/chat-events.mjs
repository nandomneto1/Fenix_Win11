import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'

// Only public, structured events cross the UI boundary. Never serialize a
// provider packet, tool credentials, binary input or private thinking blocks.
export function collectEvents(details, emit) {
  const { activity, usage } = details
  let remaining = 65536
  function truncated() {
    if (details.activityTruncated) return
    details.activityTruncated = true
    activity.push({ type: 'activity', text: 'The saved activity log reached its size limit.' })
  }
  return (event) => {
    const type = event?.type
    if (type === 'compaction' && ['started','completed'].includes(event.phase)) {
      const notice = {type, phase:event.phase, text:'Context compaction ' + event.phase + '.'}
      emit?.(notice)
      // Keep the latest state even if the ordinary transcript budget ran out.
      const previous = activity.findIndex(item => item.type === type && item.phase === event.phase)
      if (previous >= 0) activity.splice(previous,1)
      activity.push(notice)
      return
    }
    if (type === 'tool' && Number.isSafeInteger(event.key)) {
      const step = {type, key:event.key}
      for (const field of ['name','status','input','output']) {
        if (typeof event[field] !== 'string') return
        step[field] = event[field].slice(0,6100)
      }
      emit?.(step)
      const index = activity.findIndex(item => item.type === type && item.key === step.key)
      const available = remaining + (index < 0 ? 0 : JSON.stringify(activity[index]).length)
      const size = JSON.stringify(step).length
      if (size > available || (index < 0 && activity.length >= 128)) {
        if (index >= 0) activity[index].status = 'See live result · log full'
        return truncated()
      }
      remaining = available - size
      if (index >= 0) activity[index] = step
      else activity.push(step)
      return
    }
    if (type === 'usage') {
      const update = {}
      for (const key of ['used', 'limit', 'weekly', 'fiveHour']) {
        const n = event[key]
        if (!Number.isFinite(n) || n < 0) continue
        if (key === 'used' || key === 'limit') {
          if (!Number.isSafeInteger(n) || (key === 'limit' && !n)) continue
        } else if (n > 100) continue
        update[key] = n
      }
      if (Object.keys(update).length) {
        Object.assign(usage, update)
        emit?.({ type, ...usage })
      }
      return
    }
    if (!['activity', 'summary', 'text'].includes(type) || typeof event.text !== 'string') return
    const text = event.text.replace(/[\x00-\x08\x0b-\x1f\x7f]/gu, '')
    if (!text) return
    emit?.({ type, text })
    if (type === 'text') return // The final answer already belongs to the turn.
    const part = text.slice(0, remaining)
    if (remaining > 0 && activity.length < 128) {
      if (type === 'summary' && activity.at(-1)?.type === type) activity.at(-1).text += part
      else activity.push({ type, text: part })
      remaining -= part.length
      if (part.length === text.length) return
    }
    truncated()
  }
}

function privateFolder(dir) {
  const stat = fs.lstatSync(dir)
  if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077))))
    throw Error('Use a private approval directory owned by the current user.')
  return stat
}

// GTK owns a fresh 0700 directory per dispatch. A decision is a single-use,
// atomically published ASCII file named after the unpredictable request ID.
export function approvalBroker(folder, emit, timeout = 120000, signal) {
  if (!folder || !emit) return async () => false
  const dir = path.resolve(folder)
  const initial = privateFolder(dir)
  return async ({ tool, description }) => {
    if (typeof tool !== 'string' || typeof description !== 'string' || !description.trim()) return false
    const text = tool + '\n' + description
    if (text.length > 65536 || /[\x00-\x08\x0b-\x1f\x7f\p{Bidi_Control}]/u.test(text)) return false
    const id = randomUUID()
    const file = path.join(dir, id)
    const deadline = Date.now() + timeout
    emit({ type: 'approval', id, text })
    try {
      return await decision(file, deadline)
    } finally {
      emit({ type: 'approval-closed', id })
    }
  }
  async function decision(file, deadline) {
    while (!signal?.aborted && Date.now() < deadline) {
      try {
        const current = privateFolder(dir)
        if (current.dev !== initial.dev || current.ino !== initial.ino) return false
      } catch { return false }
      try {
        const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants
        const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
        try {
          const stat = fs.fstatSync(fd)
          if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16 ||
              (process.getuid && stat.uid !== process.getuid())) return false
          const bytes = Buffer.alloc(17)
          const n = fs.readSync(fd, bytes)
          return /^allow\r?\n?$/u.test(bytes.toString('utf8', 0, n))
        } finally {
          fs.closeSync(fd)
          fs.unlinkSync(file)
        }
      } catch (error) {
        if (error.code !== 'ENOENT') return false
      }
      await sleep(100)
    }
    return false
  }
}

// Ollama uses one JSON object per line. llama.cpp sends the same sequence
// as SSE data frames. Ignore private thinking fields in both protocols.
export async function localStream(response, kind, emit) {
  const decoder = new TextDecoder()
  let pending = '', total = 0, answer = '', done = false, reason
  const result = {}
  function line(raw) {
    let data = raw.trim()
    if (kind === 'llamacpp') {
      if (!data.startsWith('data:')) return
      data = data.slice(5).trim()
      if (data === '[DONE]') { done = true; return }
    }
    if (!data) return
    let packet
    try { packet = JSON.parse(data) } catch { throw Error('Malformed response from the local model.') }
    if (packet.error) throw Error('The local model reported an error during generation.')
    if (packet.model) result.model = packet.model
    const choice = packet.choices?.[0]
    const text = kind === 'ollama' ? packet.message?.content : choice?.delta?.content
    if (typeof text === 'string' && text) {
      answer += text
      emit?.({ type: 'text', text })
    }
    if (kind === 'ollama' && packet.done) {
      done = true
      result.done = true
      result.done_reason = packet.done_reason
      result.prompt_eval_count = packet.prompt_eval_count
      result.eval_count = packet.eval_count
    }
    if (choice?.finish_reason) { reason = choice.finish_reason; done = true }
    if (packet.usage) result.usage = packet.usage
  }
  for await (const chunk of response.body) {
    total += chunk.length
    if (total > 8 * 1024 * 1024) throw Error('Local model response too large.')
    const lines = (pending + decoder.decode(chunk, { stream: true })).split('\n')
    pending = lines.pop()
    for (const raw of lines) line(raw)
  }
  line(pending + decoder.decode())
  if (!done) throw Error('Local response interrupted. Review the attempt before retrying.')
  const message = { content: answer }
  if (kind === 'ollama') result.message = message
  else result.choices = [{ message, finish_reason: reason }]
  return result
}

export function reportContext(emit, input, output, limit) {
  if (!emit || !Number.isSafeInteger(input) || input < 0 || !Number.isSafeInteger(output) || output < 0) return
  emit({ type: 'usage', used: input + output, limit })
}
