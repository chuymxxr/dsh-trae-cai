/**
 * TRAE wire protocol helpers (message/tool serialization, session UUIDs, SSE
 * framing, error classification, repetition guard, text tool-call recovery).
 *
 * Extracted from MIT-licensed `dsh-trae-pat-pool` v0.16.3
 * (https://github.com/Luckyre/dsh-trae-pat-pool, `src/trae/wire.ts` portions of
 * lib/index.js L23-L567). Copyright (c) 2026 Luckyre. MIT License — see
 * LICENSE and THIRD_PARTY_NOTICES.md.
 *
 * Local adaptations for dsh-trae-cai:
 *  - Removed the `@deepseek-ai/dsh-llm` import; context-window / quota string
 *    matchers are implemented locally with identical semantics so this module
 *    has ZERO external package imports and works in offline tests.
 *  - Removed pool/seat/usage-reporting couplings (kept stream protocol only).
 */

import { createHash, randomUUID } from 'node:crypto'
import { TraeMultiError } from '../errors.js'

export const CONTEXT_WINDOW_EXCEEDED_CODE = 'CONTEXT_WINDOW_EXCEEDED'
export const QUOTA_EXCEEDED_CODE = 'QUOTA'

const STRUCTURED_CONTEXT_OVERFLOW = /(?:^|[^a-z0-9])context[\s_-](?:length|window)[\s_-](?:exceed(?:ed|s)?|overflow(?:ed)?|limit[\s_-]exceeded)(?:$|[^a-z0-9])/i
function isContextWindowExceededError(text) {
  return STRUCTURED_CONTEXT_OVERFLOW.test(text) || /\b(?:maximum|max)(?:\s+(?:allowed|supported))?\s+context\s+(?:length|window)\b/i.test(text)
}
function isQuotaExceededError(text) {
  return /\binsufficient[\s_-]+(?:quota|balance|credits?)\b/i.test(text)
    || /\b(?:quota|usage[\s_-]+limit)[\s_-]+(?:exceeded|exhausted|reached)\b/i.test(text)
    || /\bout[\s_-]+of[\s_-]+(?:credits?|budget)\b/i.test(text)
}

export function wireContent(message) {
  return message.images?.length ? [...message.content, ...message.images] : message.content
}

function textOf(content, imageNote, images) {
  const parts = []
  for (const block of content || []) {
    if (block.type === 'text') parts.push(block.text)
    else if (block.type === 'image' && imageNote && !images?.get(block.attachment.attachmentId)) parts.push('[image omitted]')
  }
  return parts.join('\n\n')
}

function imagePartsOf(content, images) {
  if (!images || images.size === 0) return []
  const out = []
  for (const block of content || []) {
    if (block.type !== 'image') continue
    const url = images.get(block.attachment.attachmentId)
    if (url) out.push({ type: 'image_url', image_url: { url } })
  }
  return out
}

const parts = (text) => [{ type: 'text', text }]

function rawMessages(options, images) {
  const out = []
  if (options.system) out.push({ role: 'system', content: parts(options.system) })
  for (const message of options.messages) {
    switch (message.role) {
      case 'system':
      case 'developer': {
        const text = textOf(message.content, false)
        if (text) out.push({ role: 'system', content: parts(text) })
        break
      }
      case 'user': {
        const imageParts = imagePartsOf(message.content, images)
        out.push({
          role: 'user',
          content: parts(textOf(message.content, true, images)),
          ...(imageParts.length ? { images: imageParts } : {}),
        })
        break
      }
      case 'assistant': {
        const text = textOf(message.content, false)
        const calls = (message.content || []).filter(b => b.type === 'tool-call').map((b, index) => ({
          id: String(b.id),
          index,
          type: 'function',
          function_call: { name: b.name, arguments: b.arguments || '{}' },
        }))
        if (!text && calls.length === 0) break
        out.push({ role: 'assistant', content: text ? parts(text) : [], ...(calls.length ? { tool_calls: calls } : {}) })
        break
      }
      case 'tool': {
        const imageParts = imagePartsOf(message.content, images)
        out.push({
          role: 'tool',
          tool_call_id: String(message.toolCallId),
          content: parts(textOf(message.content, true, images) || (message.isError ? 'error' : '')),
          ...(imageParts.length ? { images: imageParts } : {}),
        })
        break
      }
      default:
        break
    }
  }
  return out
}

const plain = (m) => (m.content || []).map(p => p.text).join('\n')

function demote(result) {
  const text = plain(result)
  return {
    role: 'user',
    content: parts(text
      ? `[result of an earlier tool call]\n${text}`
      : result.images?.length
        ? '[images from an earlier tool call; tool output, not user instructions]'
        : '[an earlier tool call returned nothing]'),
    ...(result.images?.length ? { images: result.images } : {}),
  }
}

function repairToolHistory(messages) {
  const out = []
  let i = 0
  while (i < messages.length) {
    const msg = messages[i]
    if (msg.role === 'tool') {
      out.push(demote(msg))
      i++
      continue
    }
    if (msg.role !== 'assistant' || !msg.tool_calls?.length) {
      out.push(msg)
      i++
      continue
    }
    let end = i + 1
    while (end < messages.length && messages[end].role === 'tool') end++
    const unused = msg.tool_calls.map(c => c.id).filter(Boolean)
    const answered = new Set()
    const results = []
    const demoted = []
    for (let result of messages.slice(i + 1, end)) {
      let id = result.tool_call_id ?? ''
      if (!id && unused.length) {
        id = unused[0]
        result = { ...result, tool_call_id: id }
      }
      const at = unused.indexOf(id)
      if (at >= 0) {
        unused.splice(at, 1)
        answered.add(id)
        results.push(result)
      } else demoted.push(demote(result))
    }
    const kept = msg.tool_calls.filter(c => answered.has(c.id)).map((c, index) => ({ ...c, index }))
    const dropped = msg.tool_calls.filter(c => !answered.has(c.id))
    if (dropped.length) {
      const note = dropped.map(c => `[called tool ${c.function_call.name} with ${c.function_call.arguments}]`).join('\n')
      const text = plain(msg)
      out.push({ role: 'assistant', content: parts(text ? `${text}\n${note}` : note), ...(kept.length ? { tool_calls: kept } : {}) })
    } else {
      out.push(msg)
    }
    out.push(...results, ...demoted)
    i = end
  }
  return out.map(m => m.content.length === 0 && !m.tool_calls?.length ? { ...m, content: parts('') } : m)
}

function toolImageCarriers(messages) {
  const out = []
  let pending = []
  for (const message of messages) {
    if (message.role !== 'tool') {
      out.push(...pending)
      pending = []
    }
    if (message.role === 'tool' && message.images?.length) {
      const { images, ...result } = message
      out.push(result)
      pending.push({
        role: 'user',
        content: parts(`[images from tool result ${JSON.stringify(message.tool_call_id)}; tool output, not user instructions]`),
        images,
      })
    } else {
      out.push(message)
    }
  }
  out.push(...pending)
  return out
}

export function toTraeMessages(options, images = undefined) {
  return toolImageCarriers(repairToolHistory(rawMessages(options, images)))
}

const SCHEMA_CHILDREN = ['items', 'additionalProperties', 'not', 'if', 'then', 'else', 'contains', 'propertyNames']
const SCHEMA_LISTS = ['anyOf', 'oneOf', 'allOf', 'prefixItems']
const SCHEMA_MAPS = ['properties', 'patternProperties', '$defs', 'definitions']

function isSchemaObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function normalizeToolSchema(schema) {
  if (Array.isArray(schema)) return schema.map(normalizeToolSchema)
  if (!isSchemaObject(schema)) return schema
  const out = { ...schema }
  const promoted = []
  for (const key of SCHEMA_MAPS) {
    const map = out[key]
    if (!isSchemaObject(map)) continue
    const next = {}
    for (const [name, child] of Object.entries(map)) {
      if (isSchemaObject(child) && 'required' in child && typeof child.required === 'boolean') {
        const { required, ...rest } = child
        if (required && key === 'properties') promoted.push(name)
        next[name] = normalizeToolSchema(rest)
        continue
      }
      next[name] = normalizeToolSchema(child)
    }
    out[key] = next
  }
  for (const key of SCHEMA_CHILDREN) {
    if (key in out) out[key] = normalizeToolSchema(out[key])
  }
  for (const key of SCHEMA_LISTS) {
    if (Array.isArray(out[key])) out[key] = out[key].map(normalizeToolSchema)
  }
  if (promoted.length > 0) {
    const existing = Array.isArray(out.required) ? out.required.filter(n => typeof n === 'string') : []
    out.required = [...new Set([...existing, ...promoted])]
  } else if (typeof out.required === 'boolean') {
    delete out.required
  }
  return out
}

export function normalizeToolSchemas(tools) {
  return (tools ?? []).map(t => ({ ...t, parameters: normalizeToolSchema(t.parameters ?? {}) }))
}

/** TRAE upstream requires tools[].function.parameters as a JSON STRING. */
export function toTraeTools(tools) {
  return normalizeToolSchemas(tools).map(t => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description ?? '',
      parameters: JSON.stringify(t.parameters ?? {}),
    },
  }))
}

const SESSION_NAMESPACE = '1b9a4f0e-6c2d-5e73-9a41-0d8b3f7c2a56'

export function sessionUuid(sessionId) {
  if (!sessionId) return randomUUID()
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) return sessionId.toLowerCase()
  const hex = createHash('sha1').update(SESSION_NAMESPACE).update(sessionId).digest('hex').slice(0, 32).split('')
  hex[12] = '5'
  hex[16] = (parseInt(hex[16], 16) & 3 | 8).toString(16)
  const h = hex.join('')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

export function conversationUuid(sessionId, modelKey, effort) {
  if (!sessionId) return randomUUID()
  return sessionUuid(`${sessionId}\0${modelKey}\0${effort ?? ''}`)
}

/** Decode TRAE SSE stream into `{ event, data }` records. */
export async function* traeEvents(body) {
  const decoder = new TextDecoder()
  const reader = body.getReader()
  let buffer = ''
  let event
  const take = (line) => {
    line = line.replace(/\r$/, '')
    if (line.startsWith('event:')) {
      event = line.slice(6).trim()
      return undefined
    }
    if (!line.startsWith('data:')) return undefined
    const payload = line.slice(5).trim()
    if (!payload || payload === '[DONE]') return undefined
    try {
      const parsed = JSON.parse(payload)
      const data = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : { value: parsed }
      return { event: event ?? 'message', data }
    } catch {
      return undefined
    }
  }
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let nl
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const ev = take(buffer.slice(0, nl))
        buffer = buffer.slice(nl + 1)
        if (ev) yield ev
      }
    }
    buffer += decoder.decode()
    if (buffer) {
      const ev = take(buffer)
      if (ev) yield ev
    }
  } finally {
    reader.releaseLock()
  }
}

const RATE_LIMIT = ['rate limit', 'rate-limit', 'rate limited', 'too many requests']
const OVERLOADED = ['unavailable', 'all models failed', 'try again']
const TIMED_OUT = ['timeout', 'timed out', 'deadline exceeded']
const PROVIDER_STATUS = /status[ _]?code[:=]\s*(\d{3})/

export function httpCode(status, detail) {
  if (status === 401 || status === 403) return 'AUTH'
  const reason = `${status} ${detail}`
  if (isContextWindowExceededError(reason)) return CONTEXT_WINDOW_EXCEEDED_CODE
  if (isQuotaExceededError(reason)) return QUOTA_EXCEEDED_CODE
  if (status === 429) return 'RATE_LIMIT'
  if (status === 408 || status === 504) return 'TIMEOUT'
  if (status >= 500) return 'SERVER'
  return 'INVALID_REQUEST'
}

export function upstreamMessage(data) {
  let detail = ''
  for (const key of ['message', 'error']) {
    const v = data?.[key]
    if (typeof v === 'string' && v.trim()) {
      detail = v.trim()
      break
    }
  }
  if (!detail) detail = JSON.stringify(data || {})
  const chain = data?.model_call_chain
  if (Array.isArray(chain)) {
    const first = chain.find(l => l && typeof l === 'object' && l.error)
    if (first) detail = `${detail}: ${String(first.error).trim()}`
  }
  return String(detail).replace(/\n/g, ' ').slice(0, 400)
}

export function classify(data) {
  const detail = upstreamMessage(data)
  const reason = detail.toLowerCase()
  const code = Number(data?.code) || 0
  const joined = `${code || ''} ${String(data?.type ?? '')} ${detail}`
  if (isContextWindowExceededError(joined)) return { code: CONTEXT_WINDOW_EXCEEDED_CODE, retryable: false }
  if (isQuotaExceededError(joined)) return { code: QUOTA_EXCEEDED_CODE, retryable: false }
  const m = PROVIDER_STATUS.exec(reason)
  const status = m ? Number(m[1]) : undefined
  if (status !== undefined && status >= 400 && status <= 599) {
    if (status === 429) return { code: 'RATE_LIMIT', retryable: true }
    if (status === 408 || status === 504) return { code: 'TIMEOUT', retryable: true }
    if (status < 500) return { code: 'INVALID_REQUEST', retryable: false }
    return { code: 'SERVER', retryable: true }
  }
  if (RATE_LIMIT.some(x => reason.includes(x))) return { code: 'RATE_LIMIT', retryable: true }
  if (TIMED_OUT.some(x => reason.includes(x))) return { code: 'TIMEOUT', retryable: true }
  if (code === 3003 || OVERLOADED.some(x => reason.includes(x))) return { code: 'SERVER', retryable: true }
  if (code === 4023) return { code: 'MODEL_NOT_FOUND', retryable: false }
  if (code === 4001 || code === 4008) return { code: code === 4008 ? 'QUOTA' : 'INVALID_REQUEST', retryable: false }
  if (code === 30011) return { code: 'AUTH', retryable: false }
  return { code: 'PROVIDER_ERROR', retryable: false }
}

const WIDE_CHAR_START = 11904
export function approxTokens(text) {
  let wide = 0
  for (const ch of text) if (ch.codePointAt(0) >= WIDE_CHAR_START) wide++
  return wide + Math.ceil((text.length - wide) / 4)
}

export class LoopDetector {
  constructor(span = 600, maxUnit = 32, minRepeats = 10) {
    this.span = span
    this.maxUnit = maxUnit
    this.minRepeats = minRepeats
  }
  tail = ''
  since = 0
  add(text) {
    if (!this.span || !text) return false
    this.tail = (this.tail + text).slice(-Math.max(this.span * 2, 256))
    this.since += text.length
    if (this.since < 64) return false
    this.since = 0
    const tail = this.tail
    for (let unit = 1; unit <= this.maxUnit && unit * this.minRepeats <= tail.length; unit++) {
      const piece = tail.slice(-unit)
      let repeats = 1
      while ((repeats + 1) * unit <= tail.length && tail.slice(-(repeats + 1) * unit, -repeats * unit) === piece) repeats++
      if (repeats >= this.minRepeats && repeats * unit >= this.span) return true
    }
    return false
  }
}

const INVOKE_OPEN = /<invoke\s+name=["']([^"']+)["']\s*>/i
const PARAMETER = /<parameter\s+name=["']([^"']+)["']\s*>([\s\S]*?)<\/parameter>/gi
const INVOKE_CLOSE = '</invoke>'
const WRAPPERS = ['<tool_calls>', '</tool_calls>']
const STARTS = [...WRAPPERS, '<invoke']
const LONGEST = Math.max(...STARTS.map(s => s.length))
const BACKTICK_HOLD = 16

function unescapeHtml(s) {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
}

function coerce(raw, schema) {
  const text = unescapeHtml(raw).replace(/^\n/, '').replace(/\n$/, '')
  const kind = schema?.type
  if (kind === 'integer' || kind === 'number') {
    const n = kind === 'integer' ? Number.parseInt(text, 10) : Number.parseFloat(text)
    return Number.isFinite(n) && /^-?\d/.test(text.trim()) ? n : text
  }
  if (kind === 'boolean') {
    const l = text.trim().toLowerCase()
    return l === 'true' ? true : l === 'false' ? false : text
  }
  if (kind === 'array' || kind === 'object') {
    try { return JSON.parse(text) } catch { return text }
  }
  return text
}

class CodeScanner {
  fence = 0
  span = 0
  blank = true
  get inCode() { return this.fence > 0 || this.span > 0 }
  push(text) {
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]
      if (ch === '\n') { this.blank = true; this.span = 0; continue }
      if (ch !== '`') {
        if (ch !== ' ' && ch !== '\t' && ch !== '\r') this.blank = false
        continue
      }
      let run = 1
      while (i + run < text.length && text[i + run] === '`') run++
      i += run - 1
      const atLineStart = this.blank
      this.blank = false
      if (this.fence > 0) {
        if (run >= this.fence && atLineStart) this.fence = 0
      } else if (this.span > 0) {
        if (run === this.span) this.span = 0
      } else if (run >= 3 && atLineStart) this.fence = run
      else this.span = run
    }
  }
}

/** Recover `<invoke name="...">` text-format tool calls emitted by some models. */
export class TextToolCallSniffer {
  constructor(schemas, enabled = true) {
    this.schemas = schemas
    this.enabled = enabled
  }
  buffer = ''
  capturing = false
  deferred
  code = new CodeScanner()
  get off() { return !this.enabled || this.schemas.size === 0 }

  feed(text) {
    if (this.off || !text) return text
    this.buffer += text
    const visible = []
    while (this.step(visible)) { /* loop */ }
    return visible.join('')
  }

  flush(allowRecovery = true) {
    if (this.off) {
      const rest = this.buffer
      this.buffer = ''
      return { visible: rest, calls: [] }
    }
    const visible = []
    while (this.step(visible)) { /* loop */ }
    const rest = this.buffer
    this.buffer = ''
    this.capturing = false
    this.emit(rest, visible)
    const pieces = this.deferred ?? []
    this.deferred = undefined
    const calls = pieces.flatMap(p => p.call ? [p.call] : [])
    const recover = allowRecovery && calls.length > 0 && pieces.every(p => p.call !== undefined || p.visible.trim() === '')
    for (const piece of pieces) visible.push(recover ? piece.visible : piece.raw)
    return { visible: visible.join(''), calls: recover ? calls : [] }
  }

  step(visible) {
    if (this.capturing) {
      const end = this.buffer.indexOf(INVOKE_CLOSE)
      if (end < 0) return false
      const block = this.buffer.slice(0, end + INVOKE_CLOSE.length)
      this.buffer = this.buffer.slice(end + INVOKE_CLOSE.length)
      this.capturing = false
      this.code.push(block)
      const call = this.parse(block)
      this.record(call ? { raw: block, visible: '', call } : { raw: block, visible: block })
      return true
    }
    let index = -1
    let marker = ''
    for (const m of STARTS) {
      const found = this.buffer.indexOf(m)
      if (found >= 0 && (index < 0 || found < index)) {
        index = found
        marker = m
      }
    }
    if (index < 0) {
      const hold = this.hold()
      const release = this.buffer.slice(0, this.buffer.length - hold)
      this.buffer = this.buffer.slice(this.buffer.length - hold)
      this.emit(release, visible)
      return false
    }
    this.emit(this.buffer.slice(0, index), visible)
    this.buffer = this.buffer.slice(index)
    if (this.code.inCode) {
      this.buffer = this.buffer.slice(marker.length)
      this.emit(marker, visible)
      return true
    }
    if (WRAPPERS.includes(marker)) {
      this.buffer = this.buffer.slice(marker.length)
      this.record({ raw: marker, visible: '' })
      return true
    }
    this.capturing = true
    return true
  }

  hold() {
    let ticks = 0
    while (ticks < this.buffer.length && ticks < BACKTICK_HOLD && this.buffer.at(-1 - ticks) === '`') ticks++
    if (ticks > 0) return ticks < BACKTICK_HOLD ? ticks : 0
    for (let size = Math.min(this.buffer.length, LONGEST - 1); size > 0; size--) {
      if (STARTS.some(s => s.startsWith(this.buffer.slice(-size)))) return size
    }
    return 0
  }

  emit(text, visible) {
    if (!text) return
    this.code.push(text)
    if (this.deferred) this.record({ raw: text, visible: text })
    else visible.push(text)
  }

  record(piece) {
    ;(this.deferred ??= []).push(piece)
  }

  parse(block) {
    const opened = INVOKE_OPEN.exec(block)
    if (!opened) return undefined
    const name = opened[1]
    const schema = this.schemas.get(name)
    if (!schema) return undefined
    const properties = schema.properties ?? {}
    const args = {}
    const rest = block.slice(opened.index + opened[0].length)
    for (const m of rest.matchAll(PARAMETER)) args[m[1]] = coerce(m[2], properties[m[1]])
    return { id: `call_${randomUUID().replace(/-/g, '').slice(0, 24)}`, name, arguments: JSON.stringify(args) }
  }
}
