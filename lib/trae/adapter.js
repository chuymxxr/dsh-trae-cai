/**
 * Per-account TRAE `LlmAdapter` for DSH 0.4 (package `dsh-trae-cai`).
 *
 * Strict account binding: ONE adapter instance per account (route
 * `trae-multi-<key>`). It only ever reads that account's `tokenManager`, uses
 * that account's upstream gateway host and that account's `enabledModelIds`
 * filter in `listModels()`. There is NO pool failover across accounts — if an
 * account runs out of quota, the error surfaces for THAT account instead of
 * silently spending another account's balance.
 *
 * Protocol attribution: `llm_raw_chat` request body / SSE decoding / loop guard
 * derived from MIT `dsh-trae-pat-pool` (Copyright (c) 2026 Luckyre, see LICENSE
 * & THIRD_PARTY_NOTICES.md). `llm_utils_chat` stream normalization follows
 * protocol facts documented in MIT `trae-cn-provider`.
 *
 * DSH 0.4 contract verified against `dsh-llm/lib/index.js`:
 *  - `registerAdapter(providers, adapter)` calls:
 *      adapter.providerInfo(provider) -> { id: provider, name }
 *      adapter.providerRetryPolicy(provider) -> object | undefined
 *      adapter.imageRequestTarget(provider, model, image) (only if images used)
 *      adapter.prepareCall(provider, model, signal) -> { model, stream(options) }
 *  - `stream(options)` MUST synchronously return an AsyncIterable (an async
 *    generator object satisfies this when invoked without `await`).
 *  - Errors thrown inside stream become terminal `error` finish chunks via
 *    `normalizeLlmFailure`, which preserves our own `failure` data property.
 */

import { randomUUID } from 'node:crypto'
import { TraeMultiError, redactText } from '../errors.js'
import { isTrustedTraeOrigin } from '../accounts.js'
import { isObject as isObj, safeHostname } from '../util.js'
import {
  CHAT_RAW_PATH, CHAT_UTILS_PATH, rawChatHeaders, ideGatewayHeaders, effortLabel, resolveChannelForAccount,
} from './catalog.js'
import {
  wireContent, toTraeMessages, toTraeTools, conversationUuid, traeEvents,
  httpCode, upstreamMessage, classify, approxTokens, LoopDetector, TextToolCallSniffer,
} from './wire.js'

const EFFORT_LADDER = [
  ['light', 'low'],
  ['medium'],
  ['high'],
  ['extra_high', 'xhigh'],
  ['max'],
]
const EFFORT_RUNGS = { none: 0, minimal: 0, light: 0, low: 0, medium: 1, high: 2, extra_high: 3, xhigh: 3, max: 4, ultra: 4 }

function effortFor(route, requested) {
  if (!requested || !route.efforts || route.efforts.length === 0) return undefined
  const lower = String(requested).toLowerCase()
  if (route.efforts.includes(lower)) return lower
  const rung = EFFORT_RUNGS[lower]
  if (rung === undefined) return undefined
  return EFFORT_LADDER[rung].find(name => route.efforts.includes(name))
}

function usageOf(data) {
  const n = k => {
    const v = Number(data?.[k])
    return Number.isFinite(v) && v > 0 ? v : 0
  }
  const prompt = n('prompt_tokens') || n('input_tokens')
  const completion = n('completion_tokens') || n('output_tokens')
  const read = n('cache_read_input_tokens') || (isObj(data?.prompt_tokens_details) ? Number(data.prompt_tokens_details.cached_tokens) || 0 : 0)
  const write = n('cache_creation_input_tokens')
  const out = {
    inputTokens: Math.max(0, prompt - read - write),
    outputTokens: completion,
  }
  if (n('total_tokens')) out.totalTokens = n('total_tokens')
  else out.totalTokens = out.inputTokens + out.outputTokens
  if (read) out.cacheReadTokens = read
  if (write) out.cacheWriteTokens = write
  if (n('reasoning_tokens')) out.reasoningTokens = n('reasoning_tokens')
  return out
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

const REQUEST_IMAGE_LONG_EDGE = 1024
const REQUEST_IMAGE_MAX_BYTES = 2 * 1024 * 1024
const OUTPUT_TOKENS = 32_000
const MAX_OUTPUT_TOKENS = 64_000

function* imageRefs(options) {
  for (const message of options.messages || []) {
    for (const block of message.content || []) if (block.type === 'image') yield block.attachment
  }
}

/** Resolve multimodal image bytes via DSH attachments service (optional). */
async function prepareImages(options, resolveAttachments, logger) {
  const attachments = resolveAttachments?.()
  const map = new Map()
  if (!attachments) return map
  for (const ref of imageRefs(options)) {
    if (map.has(ref.attachmentId)) continue
    try {
      const target = {
        width: REQUEST_IMAGE_LONG_EDGE,
        height: REQUEST_IMAGE_LONG_EDGE,
        maxImageBytes: REQUEST_IMAGE_MAX_BYTES,
        imageTargetBytes: REQUEST_IMAGE_MAX_BYTES,
      }
      const version = await attachments.readImageRequest(ref, target, options.signal)
      map.set(ref.attachmentId, `data:${version.mediaType};base64,${Buffer.from(version.data).toString('base64')}`)
    } catch (error) {
      if (options.signal?.aborted) throw error
      logger?.warn?.('dsh-trae-cai: image read failed; sending placeholder text')
    }
  }
  return map
}

/** Build `llm_raw_chat` request body (enterprise PAT proven path). */
export function buildRawChatBody(route, effort, sessionId, messages, tools) {
  const body = {
    function: route.wireFunction ?? 'chat',
    config_name: route.configName,
    model_name: route.key,
    user_input: '',
    messages,
    session_id: sessionId,
    conversation_id: sessionId,
    metadata: { agent_type: 'chat', use_prompt_cache_pool: true },
    tools,
    mode_type: 0,
    access_type: 4,
  }
  if (route.maxMarker) {
    body.model_auto_selection = { strategy: 'max' }
    body.context_window_size = route.contextWindow
  }
  if (effort) {
    body.custom_model = {
      config_name: route.configName,
      model_name: route.key,
      is_preset: true,
      use_remote_service: true,
      reasoning_effort: effort,
    }
    body.reasoning_effort_level = effort
  }
  return body
}

/**
 * Build `llm_utils_chat` request body (OAuth tenant gateway & personal gateway).
 * Critical upstream wire fields:
 *  - `function: 'chat_v3'`, `stream: true`
 *  - `model` / `model_name` with `__dev` suffix (`route.key`)
 *  - `tools[].function.parameters` MUST be JSON strings (`toTraeTools`)
 *  - `session_id` MUST be a non-empty string (tenant gateway returns 4001/4008 otherwise)
 */
export function buildUtilsChatBody(route, effort, sessionId, messages, tools, options = {}) {
  const body = {
    messages,
    function: route.wireFunction || 'chat_v3',
    stream: true,
    config_name: route.configName,
    model: route.key,
    model_name: route.key,
    config_source: Number.isFinite(route.configSource) ? route.configSource : 1,
    is_custom_model: false,
    provider: typeof route.provider === 'string' ? route.provider : '',
    session_id: sessionId,
    conversation_id: sessionId,
    tools: tools || [],
    tool_choice: 'auto',
  }
  if (route.maxMode || route.maxMarker) {
    body.mode_type = 1
    body.context_window_size = route.contextWindow
  }
  if (effort) body.reasoning_effort = effort
  return body
}

/**
 * Convert a `llm_raw_chat` or `llm_utils_chat` SSE event into normalized parts.
 * Handles the delta-field differences documented for `llm_utils_chat`:
 *   - text: `response` OR `content` (both are incremental deltas)
 *   - reasoning: `reasoning_content` OR `reasoning`
 *   - tool_calls: `function_call` or `function`; `partial_arguments` preferred,
 *     else `arguments` treated as prefix-accumulating when applicable.
 */
function extractEventDeltas(eventName, data) {
  const ev = String(eventName || '').toLowerCase()
  if (ev === 'output' || ev === 'message' || ev === 'text' || ev === 'content') {
    const reasoning = typeof data.reasoning_content === 'string' ? data.reasoning_content
      : typeof data.reasoning === 'string' ? data.reasoning : ''
    let response = ''
    if (typeof data.response === 'string' && data.response) response = data.response
    else if (typeof data.content === 'string' && data.content) response = data.content
    else if (Array.isArray(data.content)) {
      response = data.content.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('')
    }
    const calls = Array.isArray(data.tool_calls) ? data.tool_calls : []
    return { kind: 'output', reasoning, response, calls }
  }
  if (ev === 'token_usage' || ev === 'notify_usage' || ev === 'usage') {
    return { kind: 'usage', usage: usageOf(data.usage && isObj(data.usage) ? data.usage : data) }
  }
  if (ev === 'done' || ev === 'finish') {
    return { kind: 'done', finishReason: typeof data.finish_reason === 'string' ? data.finish_reason : undefined }
  }
  if (ev === 'error' || ev === 'biz_error') {
    return { kind: 'error', data }
  }
  return { kind: 'ignore' }
}

export class AccountTraeAdapter {
  constructor(options) {
    this.accountId = options.accountId
    this.getAccount = options.getAccount // () => live account object from host state
    this.tokenManager = options.tokenManager // per-account AccountTokenManager
    this.fetchFn = options.fetch || globalThis.fetch
    this.resolveAttachments = options.resolveAttachments || (() => undefined)
    this.logger = options.logger || console
    this.readTimeoutMs = options.readTimeoutMs || 300_000
    this.emptyRetries = options.emptyRetries ?? 1
    this.loopGuardChars = options.loopGuardChars ?? 600
    this.recoverTextToolCalls = options.recoverTextToolCalls !== false
    this.deviceName = options.deviceName || safeHostname('DESKTOP-TRAE')
    this.onCallStart = options.onCallStart // (accountId, meta) => void
  }

  // Required by DSH `registerAdapter` (`adapter.providerRetryPolicy(provider)` is called unconditionally).
  // Returning `undefined` lets DSH apply its standard retry policy resolver.
  providerRetryPolicy(_provider) {
    return undefined
  }

  imageRequestPricing(_provider, _model) {
    return undefined
  }

  account() {
    const acc = this.getAccount(this.accountId)
    if (!acc) throw new TraeMultiError('ACCOUNT_NOT_FOUND', `账号 ${this.accountId} 不存在或已删除`)
    return acc
  }

  displayName() {
    const acc = this.getAccount(this.accountId)
    if (!acc) return 'TRAE'
    const tag = acc.edition === 'enterprise' ? '（企业）' : '（个人）'
    return `TRAE · ${acc.label}${tag}`
  }

  providerInfo(provider) {
    return { id: provider, name: this.displayName() }
  }

  imageRequestTarget(_provider, _model, image) {
    return {
      width: Math.min(image.width || REQUEST_IMAGE_LONG_EDGE, REQUEST_IMAGE_LONG_EDGE),
      height: Math.min(image.height || REQUEST_IMAGE_LONG_EDGE, REQUEST_IMAGE_LONG_EDGE),
      maxImageBytes: REQUEST_IMAGE_MAX_BYTES,
      imageTargetBytes: REQUEST_IMAGE_MAX_BYTES,
    }
  }

  /** Find model route metadata from this account's live catalogModels cache. */
  findRoute(modelId) {
    const acc = this.account()
    const models = Array.isArray(acc.catalogModels) ? acc.catalogModels : []
    const target = String(modelId)
    const lower = target.toLowerCase()
    const found = models.find(m => m.id === target)
      || models.find(m => m.configName === target)
      || models.find(m => m.key === target)
      || models.find(m => m.id.toLowerCase() === lower)
      || models.find(m => m.configName.toLowerCase() === lower)
    if (found) return found
    // Fallback for a model id not in cache (e.g. historical session replay):
    return {
      id: target,
      configName: target,
      key: target.endsWith('__dev') ? target : `${target}__dev`,
      contextWindow: 200_000,
      efforts: [],
      multimodal: false,
      channel: 'llm_raw_chat',
    }
  }

  /**
   * Return ONLY models checked in `enabledModelIds` for this account.
   * This is what DSH's model picker displays (`isModelInCatalog`).
   * If catalog has never been fetched or enabledModelIds is empty:
   *  - before first fetch (catalogInitialized === false): pull from upstream
   *    so a freshly logged-in account shows its models immediately;
   *  - after user explicitly unchecked everything (catalogInitialized === true):
   *    return [] (strict respect for user's selection — no uninvited models).
   */
  async listModels(provider) {
    const acc = this.account()
    if (acc.enabled === false) return []
    const { mode } = await this.tokenManager.resolveCredentialMode()
    if (mode === 'none') {
      // Account not signed in for models yet -> omit from model picker cleanly
      // (settings page already guides PAT / OAuth sign-in).
      return []
    }
    if (!acc.catalogInitialized && (acc.catalogModels?.length ?? 0) === 0) {
      // Trigger best-effort discovery via host callback so settings mirror stays in sync.
      try {
        if (this.onEnsureCatalog) await this.onEnsureCatalog(this.accountId, false)
      } catch (error) {
        this.logger.warn(`dsh-trae-cai: [${this.accountId}] auto catalog discovery failed`)
        throw error
      }
    }
    const live = this.account()
    if (live.enabled === false) return []
    const enabledSet = new Set(Array.isArray(live.enabledModelIds) ? live.enabledModelIds : [])
    const catalog = Array.isArray(live.catalogModels) ? live.catalogModels : []
    return catalog
      .filter(m => enabledSet.has(m.id) || enabledSet.has(m.configName))
      .map(m => ({
        provider,
        id: m.id,
        name: m.name || m.id,
        description: `${m.contextWindow >= 1_000_000 ? '1M' : Math.round(m.contextWindow / 1000) + 'K'} 上下文${m.maxMode ? ' · Max' : ''}${m.multimodal ? ' · 支持图片' : ''}`,
        inputModalities: m.multimodal ? ['text', 'image'] : ['text'],
      }))
  }

  async resolveModel(provider, model, signal) {
    const route = this.findRoute(model)
    const info = {
      provider,
      id: model,
      name: model,
      inputModalities: route.multimodal ? ['text', 'image'] : ['text'],
      context: { contextWindow: route.contextWindow || 200_000 },
      defaultMaxTokens: route.outputTokens || (route.maxMode ? MAX_OUTPUT_TOKENS : OUTPUT_TOKENS),
    }
    if (route.efforts && route.efforts.length > 0) {
      info.reasoning = {
        efforts: route.efforts.map(e => ({ id: e, name: effortLabel(e) })),
        ...(route.defaultEffort && route.efforts.includes(route.defaultEffort) ? { defaultEffort: route.defaultEffort } : {}),
      }
    }
    return info
  }

  /**
   * One-shot upstream HTTP request yielding SSE `{ event, data }` events.
   * Retries once on 401/403 by refreshing this account's token (never another account).
   */
  async *postOnce({ host, channel, token, userId, bodyString, signal, secrets }) {
    const headers = channel === 'llm_utils_chat'
      ? ideGatewayHeaders(token, { userId, deviceName: this.deviceName })
      : rawChatHeaders(token, 'text/event-stream')
    const path = channel === 'llm_utils_chat' ? CHAT_UTILS_PATH : CHAT_RAW_PATH

    let response
    try {
      response = await this.fetchFn(`${host}${path}`, {
        method: 'POST',
        headers,
        body: bodyString,
        signal,
      })
    } catch (error) {
      if (signal?.aborted) throw new TraeMultiError('ABORTED', '已取消本次请求')
      throw new TraeMultiError('TRANSPORT', `无法连接 TRAE 模型网关 ${safeHost(host)}（${redactText(error?.message || '', secrets)}）`, { cause: error })
    }

    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel?.().catch(() => {})
      throw new TraeMultiError('AUTH', `模型网关鉴权失败（HTTP ${response.status}），令牌已过期或无效`, { status: response.status })
    }
    if (!response.ok) {
      const detail = redactText((await response.text()).slice(0, 400), secrets)
      throw new TraeMultiError(httpCode(response.status, detail), `TRAE 模型调用失败 HTTP ${response.status}${detail ? `：${detail}` : ''}`, { status: response.status })
    }
    if (!response.body) throw new TraeMultiError('PROVIDER_PROTOCOL_ERROR', 'TRAE 返回了空响应体')
    yield* traeEvents(response.body)
  }

  /**
   * Resolve the upstream gateway host for a channel. The result is ALWAYS an
   * official TRAE HTTPS origin — a user-edited `apiHost`/`gatewayHost`/`catalogHost`
   * pointing at a private address is rejected here so model tokens can never be
   * sent off the trust boundary (same rule as PAT exchange / OAuth refresh).
   */
  resolveTrustedGatewayHost(acc, channel) {
    const host = this.resolveGatewayHost(acc, channel)
    if (!isTrustedTraeOrigin(host)) {
      throw new TraeMultiError(
        'UNTRUSTED_HOST',
        `模型网关地址 ${safeHost(host)} 不是受信任的 TRAE 官方 HTTPS 域名，已拒绝发送令牌。请在「设置 → TRAE 多账号」恢复官方地址`,
      )
    }
    return host
  }

  resolveGatewayHost(acc, channel) {
    if (channel === 'llm_utils_chat') {
      // Prefer the catalog's origin (per-account cached routes carry catalogHost)
      const models = Array.isArray(acc.catalogModels) ? acc.catalogModels : []
      const fromCatalog = models.find(m => m.catalogHost)?.catalogHost
      if (fromCatalog) return fromCatalog
      if (acc.edition === 'personal') return acc.gatewayHost || 'https://trae-api-cn.mchost.guru'
      return acc.gatewayHost || acc.consoleHost || 'https://console.enterprise.trae.cn'
    }
    const models = Array.isArray(acc.catalogModels) ? acc.catalogModels : []
    const fromCatalog = models.find(m => m.catalogHost && m.channel === 'llm_raw_chat')?.catalogHost
    return fromCatalog || acc.apiHost || 'https://api.enterprise.trae.cn'
  }

  /**
   * DSH 0.4 `prepareCall` — binds exact model metadata and a one-generation
   * stream entry point. Returned `stream` is a normal function returning an
   * AsyncGenerator synchronously (never a Promise of a generator).
   */
  async prepareCall(provider, model, signal) {
    const resolved = await this.resolveModel(provider, model, signal)
    const adapter = this
    return {
      model: resolved,
      stream(options) {
        return adapter.stream(options)
      },
    }
  }

  /** `stream` is an async generator method: calling `adapter.stream(opts)` synchronously yields an AsyncGenerator. */
  async *stream(options) {
    const acc = this.account()
    const route = this.findRoute(options.model)
    const { mode, oauthPayload } = await this.tokenManager.resolveCredentialMode()
    const plan = resolveChannelForAccount(acc, mode, oauthPayload)
    const channel = route.channel || plan.channel
    // Trust-boundary gate: rejects private/unofficial gateway hosts BEFORE any token is sent.
    const gatewayHost = this.resolveTrustedGatewayHost(acc, channel)
    if (mode === 'none') {
      throw new TraeMultiError('MISSING_CREDENTIAL', `账号「${acc.label}」尚未登录模型，请在「设置 → TRAE 多账号」填写 PAT 或点击「一键授权登录」`)
    }
    const oauthUserId = oauthPayload?.userId !== undefined ? String(oauthPayload.userId) : undefined

    const effort = effortFor(route, options.reasoningEffort)
    const sessionSeed = options.sessionId ? String(options.sessionId) : randomUUID()
    // Include accountId in the seed so two accounts never collide on upstream conversation ids.
    const upstreamSession = conversationUuid(`${acc.id}:${sessionSeed}`, route.key, effort)

    const images = route.multimodal ? await prepareImages(options, this.resolveAttachments, this.logger) : undefined
    const rawMsgs = toTraeMessages(options, images).map(m => ({
      role: m.role,
      content: wireContent(m),
      ...(m.tool_calls?.length ? { tool_calls: m.tool_calls } : {}),
      ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
      ...(m.role === 'tool' ? { name: m.name || undefined } : {}),
    }))

    const payloadObj = channel === 'llm_utils_chat'
      ? buildUtilsChatBody(route, effort, upstreamSession, rawMsgs, toTraeTools(options.tools), options)
      : buildRawChatBody(route, effort, upstreamSession, rawMsgs, toTraeTools(options.tools))
    const payloadString = JSON.stringify(payloadObj)
    const schemas = new Map((options.tools ?? []).map(t => [t.name, t.parameters ?? {}]))

    // Per-stream state
    let next = 0
    let reasoningIdx
    let reasoningText = ''
    let textIdx
    let text = ''
    const tools = new Map()
    const recovered = []
    const ends = []
    let usage
    let upstreamFinish = 'stop'
    let stopped
    let produced = false
    let outputTokens = 0
    const budget = options.maxTokens
    const contentLoop = new LoopDetector(this.loopGuardChars)
    const reasoningLoop = new LoopDetector(this.loopGuardChars)
    const sniffer = new TextToolCallSniffer(schemas, this.recoverTextToolCalls)

    const controller = new AbortController()
    const onAbort = () => controller.abort(options.signal?.reason)
    if (options.signal?.aborted) onAbort()
    options.signal?.addEventListener('abort', onAbort, { once: true })

    const emitText = function* (piece) {
      if (!piece) return
      if (textIdx === undefined) {
        const idx = textIdx = next++
        yield { type: 'block-start', index: idx, blockType: 'text' }
        ends.push(() => ({ type: 'block-end', index: idx, block: { type: 'text', text } }))
      }
      text += piece
      yield { type: 'text-delta', index: textIdx, text: piece }
    }

    const emitRecovered = function* (calls) {
      for (const c of calls) {
        const state = { index: next++, id: c.id, name: c.name, args: c.arguments }
        recovered.push(state)
        yield { type: 'block-start', index: state.index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: state.index, id: state.id, name: state.name, argumentsDelta: state.args }
        ends.push(() => ({ type: 'block-end', index: state.index, block: { type: 'tool-call', id: state.id, name: state.name, arguments: state.args } }))
      }
    }

    try {
      const totalAttempts = this.emptyRetries + 1

      for (let attempt = 0; attempt < totalAttempts; attempt++) {
        let errorData
        let idleTimer
        const armIdle = () => {
          clearTimeout(idleTimer)
          if (this.readTimeoutMs > 0) {
            idleTimer = setTimeout(() => controller.abort(new Error('idle-timeout')), this.readTimeoutMs)
            if (typeof idleTimer.unref === 'function') idleTimer.unref()
          }
        }

        // Retry once on 401/403 with forced token refresh for THIS account only.
        let refreshedAuth = false
        for (let httpAttempt = 0; httpAttempt < 2; httpAttempt++) {
          try {
            const session = await this.tokenManager.get(httpAttempt > 0)
            const secrets = [session.token]
            armIdle()
            for await (const ev of this.postOnce({ host: gatewayHost, channel, token: session.token, userId: oauthUserId, bodyString: payloadString, signal: controller.signal, secrets })) {
              armIdle()
              const delta = extractEventDeltas(ev.event, ev.data)
              if (delta.kind === 'output') {
                if (delta.reasoning) {
                  produced = true
                  if (reasoningIdx === undefined) {
                    const idx = reasoningIdx = next++
                    yield { type: 'block-start', index: idx, blockType: 'reasoning' }
                    ends.push(() => ({ type: 'block-end', index: idx, block: { type: 'reasoning', text: reasoningText } }))
                  }
                  reasoningText += delta.reasoning
                  yield { type: 'reasoning-delta', index: reasoningIdx, text: delta.reasoning }
                }
                if (delta.response) {
                  produced = true
                  yield* emitText(sniffer.feed(delta.response))
                }
                for (const call of delta.calls) {
                  produced = true
                  const key = Number(call.index) || 0
                  const fc = call.function_call ?? call.function ?? {}
                  let state = tools.get(key)
                  if (!state) {
                    state = {
                      index: next++,
                      id: typeof call.id === 'string' && call.id ? call.id : `call_${randomUUID().slice(0, 8)}`,
                      name: '',
                      args: '',
                    }
                    tools.set(key, state)
                    const s = state
                    yield { type: 'block-start', index: s.index, blockType: 'tool-call' }
                    ends.push(() => ({ type: 'block-end', index: s.index, block: { type: 'tool-call', id: s.id, name: s.name, arguments: s.args || '{}' } }))
                  } else if (typeof call.id === 'string' && call.id && state.args === '' && !state.name) {
                    state.id = call.id
                  }
                  if (typeof fc.name === 'string' && fc.name) state.name = fc.name
                  // `partial_arguments` is a pure delta; `arguments` may be a delta or cumulative snapshot.
                  let fragment = ''
                  if (typeof fc.partial_arguments === 'string') {
                    fragment = fc.partial_arguments
                  } else if (typeof fc.arguments === 'string') {
                    const raw = fc.arguments
                    if (state.args && raw.startsWith(state.args) && raw.length >= state.args.length) {
                      fragment = raw.slice(state.args.length) // cumulative snapshot -> append only the new tail
                    } else {
                      fragment = raw
                    }
                  } else if (fc.arguments !== undefined && fc.arguments !== null) {
                    fragment = JSON.stringify(fc.arguments)
                  }
                  state.args += fragment
                  yield {
                    type: 'tool-call-delta',
                    index: state.index,
                    id: state.id,
                    ...(state.name ? { name: state.name } : {}),
                    argumentsDelta: fragment,
                  }
                }
                outputTokens += approxTokens(delta.response) + approxTokens(delta.reasoning)
                if (contentLoop.add(delta.response) || reasoningLoop.add(delta.reasoning)) {
                  stopped = 'max-tokens'
                } else if (budget !== undefined && budget > 0 && outputTokens >= budget) {
                  stopped = 'max-tokens'
                }
                if (stopped) {
                  controller.abort(new Error('guard'))
                  break
                }
              } else if (delta.kind === 'usage') {
                usage = delta.usage
              } else if (delta.kind === 'done') {
                if (delta.finishReason) upstreamFinish = delta.finishReason
              } else if (delta.kind === 'error') {
                errorData ??= delta.data
              }
            }
            break // stream completed without throwing
          } catch (err) {
            if (err?.code === 'AUTH' && err.status && !refreshedAuth && !controller.signal.aborted && !produced) {
              refreshedAuth = true
              this.tokenManager.reset()
              continue // retry once with fresh JWT for THIS account only
            }
            if (!stopped) {
              if (options.signal?.aborted) throw new TraeMultiError('ABORTED', '已取消本次请求')
              if (controller.signal.aborted) throw new TraeMultiError('TIMEOUT', `TRAE 上游 ${Math.round(this.readTimeoutMs / 1000)} 秒无数据，已结束本轮`)
              if (err instanceof TraeMultiError) throw err
              throw new TraeMultiError('TRANSPORT', `读取 TRAE 模型流失败（${redactText(err?.message || '')}）`, { cause: err })
            }
          } finally {
            clearTimeout(idleTimer)
          }
          break
        }

        if (produced || stopped) {
          if (errorData && !stopped) {
            const verdict = classify(errorData)
            this.logger.warn(`dsh-trae-cai: [${acc.id}] upstream error after output: ${verdict.code}`)
          }
          break
        }
        const verdict = errorData ? classify(errorData) : { code: 'EMPTY_RESPONSE', retryable: true }
        if (!verdict.retryable || attempt === totalAttempts - 1) {
          throw new TraeMultiError(
            verdict.code,
            errorData ? `TRAE（${acc.label}）：${redactText(upstreamMessage(errorData))}` : `TRAE（${acc.label}）本轮未返回任何内容，请重试`,
          )
        }
        await sleep(1000 * (attempt + 1))
      }

      const tail = sniffer.flush(tools.size === 0)
      yield* emitText(tail.visible)
      yield* emitRecovered(tail.calls)
      for (const end of ends) yield end()

      if (!usage) {
        if (produced) usage = { inputTokens: 0, outputTokens }
      }
      if (usage) yield { type: 'usage', usage }

      let reason
      if (stopped) reason = { kind: 'max-tokens' }
      else if (tools.size > 0 || recovered.length > 0) reason = { kind: 'tool-calls' }
      else if (upstreamFinish === 'length' || upstreamFinish === 'max_tokens') reason = { kind: 'max-tokens' }
      else reason = { kind: 'stop' }
      yield { type: 'finish', reason }
    } finally {
      options.signal?.removeEventListener('abort', onAbort)
    }
  }
}

function safeHost(url) {
  try { return new URL(url).origin } catch { return String(url) }
}
