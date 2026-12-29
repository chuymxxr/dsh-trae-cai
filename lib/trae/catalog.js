/**
 * Model catalog fetching and chat-model filtering for TRAE enterprise/personal.
 *
 * Enterprise PAT channel:
 *   POST <apiHost>/api/ide/v1/batch_get_detail_param  { functions: ['chat'], ... }
 *   -> chat over POST <apiHost>/api/ide/v2/llm_raw_chat
 *
 * OAuth tenant gateway & personal gateway channel (protocol facts):
 *   POST <gateway>/api/ide/v1/get_detail_param  { function: 'chat_v3', ... }
 *   (plus optional 'solo_agent' on personal), headers MUST carry integer
 *   x-app-version-code >= 20260901 and real `DeviceName` hostname so upstream
 *   returns the full catalog instead of 2 trial `fast_apply` rows.
 *   -> chat over POST <gateway>/api/agent/v3/llm_utils_chat
 */

import { TraeMultiError, redactText } from '../errors.js'
import { isTrustedTraeOrigin } from '../accounts.js'
import { isObject as isObj } from '../util.js'

export const CATALOG_BATCH_PATH = '/api/ide/v1/batch_get_detail_param'
export const CATALOG_DETAIL_PATH = '/api/ide/v1/get_detail_param'
export const CHAT_RAW_PATH = '/api/ide/v2/llm_raw_chat'
export const CHAT_UTILS_PATH = '/api/agent/v3/llm_utils_chat'

// Upstream identity for the enterprise PAT channel. `originator` / `user-agent`
// values are what the TRAE gateway expects from an IDE client; they are protocol
// facts (see THIRD_PARTY_NOTICES.md), not this plugin's own identity.
export const DEFAULT_IDENTITY = Object.freeze({
  appId: '7b3f9dc2-8a4e-5c6d-2f1b-9e4a3c5b7df0',
  ideFunction: 'chat',
  ideVersion: '99.99.99',
  ideVersionCode: '20260908',
  clientVersion: '0.206.1-tob',
  originator: 'codex_exec',
})

export const OAUTH_IDENTITY = Object.freeze({
  appId: '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8',
  ideVersion: '3.4.1',
  // Pure integer >= 20260901 unlocks the full non-trial catalog.
  versionCode: '20261124',
})

const INTERNAL_USAGE = new Set([
  'summary', 'fast_apply', 'fast_apply_new', 'title_generation',
  'input_optimization', 'custom_model', 'apply', 'inline_edit', 'embedding',
])
const INTERNAL_CONFIG_NAMES = new Set([
  'summary', 'custom_model_placeholder', 'custom_model', 'fast_apply', 'fast_apply_new',
  'title_generation', 'input_optimization', 'fast_edit', 'apply_model',
])
const BLOCKED_PREFIXES = ['custom_', 'search_agent', 'browser_use', 'computer_use', 'file_search', 'explore_', 'summary_']
const EFFORT_NAMES = Object.freeze({
  light: 'Light',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  extra_high: 'Extra High',
  xhigh: 'Extra High',
  max: 'Max',
})
const VALID_EFFORTS = new Set(['light', 'low', 'medium', 'high', 'extra_high', 'xhigh', 'max'])

const arr = v => Array.isArray(v) ? v : []
const rec = v => isObj(v) ? v : undefined
const posNum = v => {
  if (v === undefined || v === null || v === '' || typeof v === 'boolean') return undefined
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : undefined
}
const asEffort = v => typeof v === 'string' && VALID_EFFORTS.has(v.toLowerCase()) ? v.toLowerCase() : undefined

export function effortLabel(e) {
  return EFFORT_NAMES[e] || e
}

/** Decide if a catalog config item is a user-facing chat model. */
export function isChatCatalogEntry(config, options = {}) {
  if (!isObj(config)) return false
  const configName = typeof config.config_name === 'string' ? config.config_name.trim() : ''
  if (!configName) return false
  const lower = configName.toLowerCase()
  if (INTERNAL_CONFIG_NAMES.has(lower)) return false
  if (config.config_switch === false || config.is_invisible_to_user === true) return false
  if (BLOCKED_PREFIXES.some(p => lower.startsWith(p))) return false
  if (lower.endsWith('-auto')) return false

  // `usage` (when present) is the most reliable non-chat discriminator.
  const usage = typeof config.usage === 'string' ? config.usage : typeof config.model_usage === 'string' ? config.model_usage : ''
  if (usage) {
    if (INTERNAL_USAGE.has(usage.toLowerCase())) return false
    if (options.strictUsage && usage !== 'chat_completion') return false
    if (!usage.toLowerCase().includes('chat') && !usage.toLowerCase().includes('agent') && !usage.toLowerCase().includes('solo')) {
      return false
    }
  }

  const display = rec(config.display_config) ?? {}
  if (display.is_custom_model === true || config.is_custom_model === true) return false

  // Must carry a wire model key (`model_name`) from model_detail_list.
  const details = arr(config.model_detail_list).map(rec).filter(Boolean)
  const standard = details.find(d => String(d.model_name || '').endsWith('__dev')) ?? details[0]
  if (!standard || typeof standard.model_name !== 'string' || !standard.model_name) return false
  if (lower.includes('fast_apply') || lower.includes('title_gen')) return false
  return true
}

/** Normalize one `config_info` item into our persisted catalog model shape. */
export function normalizeCatalogItem(config, { fn = 'chat', channel = 'llm_raw_chat' } = {}) {
  if (!isChatCatalogEntry(config)) return null
  const configName = config.config_name.trim()
  const display = rec(config.display_config) ?? {}
  const details = arr(config.model_detail_list).map(rec).filter(Boolean)
  const standard = details.find(d => String(d.model_name).endsWith('__dev')) ?? details[0]
  const standardKey = String(standard.model_name)
  const maxDetail = details.find(d => String(d.model_name).endsWith('__max'))

  const windows = rec(config.context_window_tokens) ?? {}
  const standardWindow = posNum(windows.dev)
    ?? posNum(standard.prompt_max_tokens)
    ?? posNum(standard.context_window_size)
    ?? posNum(config.context_window)
    ?? 200_000
  const maxWindow = posNum(windows.max) ?? (maxDetail ? posNum(maxDetail.prompt_max_tokens) : undefined)

  // Reasoning effort config sits on config_info in both gateways (and sometimes inside model_detail_list).
  const reasoning = rec(config.reasoning_effort_config) ?? rec(standard.reasoning_effort_config) ?? {}
  const efforts = reasoning.support_thinking === false
    ? []
    : arr(reasoning.options ?? reasoning.levels).map(o => asEffort(rec(o)?.level ?? rec(o)?.value ?? o)).filter(Boolean)
  const defaultEffort = asEffort(reasoning.default_level ?? reasoning.default_effort)

  // Wire function: llm_raw_chat shelves chat models under `chat`; llm_utils_chat uses `chat_v3` (or raw_chat_function if given).
  const rawFn = typeof standard.raw_chat_function === 'string' && standard.raw_chat_function
    ? standard.raw_chat_function : undefined
  const wireFunction = channel === 'llm_raw_chat'
    ? (fn && fn !== 'chat' ? fn : 'chat')
    : (rawFn || 'chat_v3')

  const maxEnabled = (display.max_mode === true || config.max_mode === true || standard.max_mode === true)
  const hasSeparateMax = Boolean(maxEnabled && maxDetail && maxWindow && maxWindow > standardWindow)

  const model = {
    id: typeof display.display_name === 'string' && display.display_name.trim() ? display.display_name.trim() : configName,
    configName,
    key: hasSeparateMax && typeof maxDetail.model_name === 'string' ? maxDetail.model_name : standardKey,
    ...(channel === 'llm_utils_chat' ? { wireFunction } : (fn && fn !== 'chat' ? { wireFunction: fn } : {})),
    contextWindow: hasSeparateMax ? maxWindow : standardWindow,
    ...(posNum(standard.max_tokens) !== undefined ? { outputTokens: posNum(standard.max_tokens) } : {}),
    efforts: [...new Set(efforts)],
    ...(defaultEffort && efforts.includes(defaultEffort) ? { defaultEffort } : {}),
    // Only trust explicit multimodal flags from live detail_param; default false (avoids 1210).
    multimodal: display.multimodal === true || config.multimodal === true,
    maxMode: hasSeparateMax,
    maxMarker: maxEnabled && !hasSeparateMax,
    ...(typeof config.config_source === 'number' ? { configSource: config.config_source } : {}),
    ...(channel === 'llm_utils_chat' ? { provider: typeof config.provider === 'string' ? config.provider : '' } : {}),
  }
  return model
}

/**
 * Parse responses from `batch_get_detail_param` OR `get_detail_param`.
 * Upstream has three observed envelopes:
 *   1. `{ function_configs: [ { function, config_info_list: [...] } ] }`
 *   2. `{ data: { function_configs: [...] } }` / `{ data: { config_info_list: [...] } }`
 *   3. `{ config_info_list: [...] }` (top-level, get_detail_param)
 */
export function parseCatalogResponse(payload, options = {}) {
  const root = rec(payload)
  if (!root) return []
  const channel = options.channel || 'llm_raw_chat'
  const groups = []
  const collectGroups = obj => {
    if (!isObj(obj)) return
    for (const fc of arr(obj.function_configs)) {
      if (!isObj(fc)) continue
      for (const c of arr(fc.config_info_list)) groups.push({ fn: typeof fc.function === 'string' ? fc.function : (options.function || 'chat'), config: c })
    }
    for (const c of arr(obj.config_info_list)) {
      groups.push({ fn: typeof c.function === 'string' ? c.function : (options.function || 'chat'), config: c })
    }
  }
  collectGroups(root)
  collectGroups(rec(root.data))
  collectGroups(rec(root.Data))
  collectGroups(rec(root.result))

  const models = []
  const seen = new Set()
  for (const { fn, config } of groups) {
    const model = normalizeCatalogItem(config, { fn, channel })
    if (!model) continue
    const dedupKey = model.configName.toLowerCase()
    if (seen.has(dedupKey)) continue
    seen.add(dedupKey)
    models.push(model)
  }

  // Guarantee uniqueness of `id` across the catalog (DSH `listModels` rejects
  // duplicate ids with INVALID_CATALOG). Keep friendly display_name when unique;
  // fall back to unique `configName` only for colliding display names.
  const idCounts = new Map()
  for (const m of models) idCounts.set(m.id.toLowerCase(), (idCounts.get(m.id.toLowerCase()) || 0) + 1)
  const usedIds = new Set()
  for (const m of models) {
    let candidate = m.id
    if ((idCounts.get(m.id.toLowerCase()) || 0) > 1 || usedIds.has(candidate.toLowerCase())) {
      candidate = m.configName
    }
    let suffix = 2
    const base = candidate
    while (usedIds.has(candidate.toLowerCase())) candidate = `${base}-${suffix++}`
    m.id = candidate
    usedIds.add(candidate.toLowerCase())
  }
  return models
}

export function catalogBodyBatch() {
  return {
    functions: ['chat'],
    agent_type: 'chat',
    current_config_info: { config_name: '', is_custom_model: false },
    mode_type: 0,
    access_type: 4,
    ab_force_vids: '',
    ab_autotest_advanced_mode: 0,
    show_custom_model: true,
  }
}

export function catalogBodyDetail(fn = 'chat_v3') {
  return {
    function: fn,
    config_names: null,
    need_prompt: false,
    current_config_info: null,
    poly_prompt: true,
    mode_type: null,
    agent_type: null,
  }
}

/** Headers for enterprise PAT `llm_raw_chat` / `batch_get_detail_param`. */
export function rawChatHeaders(token, accept = 'text/event-stream') {
  const id = DEFAULT_IDENTITY
  return {
    'content-type': 'application/json',
    accept,
    originator: id.originator,
    'user-agent': `codex_exec/${id.clientVersion} (dsh-trae-cai) unknown (codex_exec; ${id.clientVersion})`,
    'x-request-id': globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    authorization: `Cloud-IDE-JWT ${token}`,
    'x-app-id': id.appId,
    'x-ide-function': id.ideFunction,
    'x-ide-version': id.ideVersion,
    'x-ide-version-code': id.ideVersionCode,
    version: id.clientVersion,
  }
}

/** IDE headers for `get_detail_param` and `llm_utils_chat` (numeric version code + real DeviceName). */
export function ideGatewayHeaders(token, { userId, deviceName, accept = 'text/event-stream' } = {}) {
  const machineId = deviceName || 'DESKTOP'
  return {
    'content-type': 'application/json',
    accept,
    authorization: `Cloud-IDE-JWT ${token}`,
    'x-cloudide-token': token,
    'x-ide-token': token,
    ...(userId ? { 'x-uid': String(userId), 'X-Uid': String(userId) } : {}),
    'x-app-id': OAUTH_IDENTITY.appId,
    'x-app-version': 'default',
    'x-app-version-code': OAUTH_IDENTITY.versionCode,
    'x-device-id': machineId,
    'x-machine-id': machineId,
    DeviceName: machineId,
    'x-ide-version': OAUTH_IDENTITY.ideVersion,
    'x-ide-version-code': OAUTH_IDENTITY.versionCode,
    'x-ide-version-type': 'stable',
    'x-ide-function': 'chat_v3',
    'x-request-id': globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`,
  }
}

/** Decide which upstream channel an account's model calls use, based on account edition & active login mode. */
export function resolveChannelForAccount(account, modelLoginMode, oauthPayload) {
  if (account.edition === 'personal') {
    if (modelLoginMode === 'pat') {
      // Personal PAT -> llm_raw_chat on configured apiHost (protocol-implemented; needs real personal account verification).
      return {
        channel: 'llm_raw_chat',
        host: account.apiHost || 'https://api.trae.cn',
        catalogPrimary: 'batch',
      }
    }
    // Personal OAuth -> consumer CN gateway `llm_utils_chat` chat_v3.
    return {
      channel: 'llm_utils_chat',
      host: (oauthPayload?.apiHost && safeOrigin(oauthPayload.apiHost)) || account.gatewayHost || 'https://trae-api-cn.mchost.guru',
      catalogPrimary: 'detail',
      extraFunctions: ['solo_agent'],
    }
  }

  // Enterprise
  if (modelLoginMode === 'oauth' && oauthPayload) {
    // OAuth callback host (e.g. https://console.enterprise.trae.cn) is the tenant AI gateway.
    const gateway = safeOrigin(oauthPayload.apiHost) || safeOrigin(oauthPayload.host) || account.gatewayHost || 'https://console.enterprise.trae.cn'
    return { channel: 'llm_utils_chat', host: gateway, catalogPrimary: 'detail' }
  }
  // Enterprise PAT (default proven path)
  return {
    channel: 'llm_raw_chat',
    host: account.apiHost || 'https://api.enterprise.trae.cn',
    catalogPrimary: 'batch',
  }
}

function safeOrigin(value) {
  if (typeof value !== 'string' || !value) return undefined
  try { return new URL(value).origin } catch { return undefined }
}

/**
 * Fetch the live catalog for one account with 401 single-refresh retry.
 * Returns `{ models, channelInfo, fetchedAt, warning? }`.
 */
export async function fetchAccountCatalog({ account, tokenManager, fetchFn = globalThis.fetch, deviceName, logger }) {
  const { mode, oauthPayload } = await tokenManager.resolveCredentialMode()
  const plan = resolveChannelForAccount(account, mode, oauthPayload)
  const userId = oauthPayload?.userId ? String(oauthPayload.userId) : undefined

  const postCatalog = async (host, path, body, isDetail) => {
    // Trust-boundary gate: catalog requests carry the model JWT, so only official
    // TRAE HTTPS origins may be used (mirrors PAT exchange / OAuth refresh rules).
    if (!isTrustedTraeOrigin(host)) {
      throw new TraeMultiError('UNTRUSTED_HOST', '模型目录地址不是受信任的 TRAE 官方 HTTPS 域名，已拒绝发送令牌')
    }
    let session = await tokenManager.get(false)
    for (let attempt = 0; ; attempt++) {
      const headers = isDetail
        ? ideGatewayHeaders(session.token, { userId, deviceName, accept: 'application/json' })
        : rawChatHeaders(session.token, 'application/json')
      const response = await fetchFn(`${host}${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      })
      if ((response.status === 401 || response.status === 403) && attempt === 0) {
        await response.body?.cancel?.().catch(() => {})
        tokenManager.reset()
        session = await tokenManager.get(true)
        continue
      }
      const text = await response.text()
      if (!response.ok) {
        throw new TraeMultiError('CATALOG_HTTP', `拉取模型目录失败（HTTP ${response.status}）`, { status: response.status })
      }
      try { return JSON.parse(text) } catch { throw new TraeMultiError('CATALOG_FORMAT', '模型目录响应不是合法 JSON') }
    }
  }

  const attempts = []
  if (plan.catalogPrimary === 'batch') {
    attempts.push(async () => {
      const payload = await postCatalog(plan.host, CATALOG_BATCH_PATH, catalogBodyBatch(), false)
      const models = parseCatalogResponse(payload, { channel: 'llm_raw_chat', function: 'chat' }).map(m => ({ ...m, channel: 'llm_raw_chat', catalogHost: plan.host }))
      if (models.length === 0) throw new Error('batch_get_detail_param 返回 0 个聊天模型')
      return models
    })
    // Fallback: tenant detail_param on the same host (or OAuth tenant host if present).
    attempts.push(async () => {
      const host = plan.host
      const payload = await postCatalog(host, CATALOG_DETAIL_PATH, catalogBodyDetail('chat_v3'), true)
      const models = parseCatalogResponse(payload, { channel: 'llm_utils_chat', function: 'chat_v3' }).map(m => ({ ...m, channel: 'llm_utils_chat', catalogHost: host }))
      if (models.length === 0) throw new Error('get_detail_param 返回 0 个聊天模型')
      return models
    })
  } else {
    attempts.push(async () => {
      const payload = await postCatalog(plan.host, CATALOG_DETAIL_PATH, catalogBodyDetail('chat_v3'), true)
      const models = parseCatalogResponse(payload, { channel: 'llm_utils_chat', function: 'chat_v3' }).map(m => ({ ...m, channel: 'llm_utils_chat', catalogHost: plan.host }))
      if (models.length === 0) throw new Error('get_detail_param 返回 0 个聊天模型')
      // Personal gateway often lists additional chat models under solo_agent.
      if (plan.extraFunctions) {
        for (const fn of plan.extraFunctions) {
          try {
            const extra = await postCatalog(plan.host, CATALOG_DETAIL_PATH, catalogBodyDetail(fn), true)
            const extraModels = parseCatalogResponse(extra, { channel: 'llm_utils_chat', function: fn })
            const known = new Set(models.map(m => m.configName.toLowerCase()))
            for (const m of extraModels) {
              if (!known.has(m.configName.toLowerCase())) {
                known.add(m.configName.toLowerCase())
                models.push({ ...m, channel: 'llm_utils_chat', catalogHost: plan.host, wireFunction: fn })
              }
            }
          } catch { /* optional extra function shelf */ }
        }
      }
      return models
    })
  }

  let lastError
  for (let i = 0; i < attempts.length; i++) {
    try {
      const models = await attempts[i]()
      return {
        models,
        channel: models[0]?.channel || plan.channel,
        host: models[0]?.catalogHost || plan.host,
        fetchedAt: Date.now(),
        warning: i > 0 ? '已通过备用目录接口拉取模型列表' : undefined,
      }
    } catch (error) {
      lastError = error
    }
  }
  const err = lastError instanceof TraeMultiError
    ? lastError
    : new TraeMultiError('CATALOG_FAILED', redactText(`拉取模型目录失败：${lastError?.message || lastError}`))
  if (logger) logger.warn(`dsh-trae-cai: [${account.id}] catalog fetch failed [${err.code}]`)
  throw err
}
