/**
 * TRAE three-book quota engine (A seat quota, B paygo quota, C personal credit packs).
 *
 * Three-book quota arithmetic, console session management and personal pack parsing.
 *
 * IRON RULES enforced here:
 *  1. A (seat, CNY per cycle), B (paygo, CNY or unlimited sentinel) and C
 *     (personal credit packs, credits) are NEVER added together and NEVER
 *     averaged into one blended percentage.
 *  2. Paygo sentinels (`9999999999`, negative values such as `-1`) mean
 *     "unlimited" and are flagged `unlimited: true` with `limit: null` so no
 *     arithmetic can accidentally include 9,999,999,999.
 *  3. Missing / non-numeric / boolean / empty-string money values are never
 *     coerced to 0 by `Number(x || 0)`. Missing paygo usage reports
 *     `usedKnown: false` ("已用未提供").
 */

import { TraeMultiError, publicError, redactText } from './errors.js'
import { isTrustedTraeOrigin, normalizeOrigin } from './accounts.js'
import { isObject } from './util.js'

export const NOT_LOGGED_IN = 30011
export const PATH_LOGIN = '/trae/gtm/tob/api/v1/account/login'
export const PATH_QUOTA = '/trae/gtm/tob/api/v1/config/get_personal_quota'
export const PATH_CORE = '/trae/gtm/tob/api/v1/config/get_personal_core_data'
export const PATH_DETAIL = '/trae/gtm/tob/api/v1/config/get_user_token_usage_detail'

export const IDE_PAY_PATHS = [
  '/trae/api/v2/pay/ide_user_ent_usage',
  '/trae/api/v1/pay/ide_user_ent_usage',
]
export const DEFAULT_PAY_HOST = 'https://api.trae.cn'

const DAY_MS = 24 * 60 * 60 * 1000
const DEFAULT_RANGE_MS = 30 * DAY_MS
const DEFAULT_TIMEOUT_MS = 20_000
const DEFAULT_CACHE_TTL_MS = 30_000

/** Parse a finite numeric value without turning null, '' or booleans into zero. */
export function finiteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && value.trim() !== '') {
    const number = Number(value)
    return Number.isFinite(number) ? number : undefined
  }
  return undefined
}

export function timestamp(value) {
  const number = finiteNumber(value)
  // Timestamps < 1e12 are SECONDS (e.g. 1798732799); >= 1e12 are milliseconds.
  if (number !== undefined) return number > 0 ? (number < 1e12 ? number * 1000 : number) : undefined
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(value.trim())) return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

function messageOf(body) {
  if (!isObject(body)) return ''
  const text = typeof body.message === 'string' ? body.message
    : typeof body.msg === 'string' ? body.msg
      : typeof body.Message === 'string' ? body.Message : ''
  return text.replace(/\s+/g, ' ').trim().slice(0, 240)
}

function parseJson(text) {
  try { return JSON.parse(text) } catch { return undefined }
}

/** Parse Set-Cookie safely; prefer X-Cloudide-Tob-Session and split at cookie-name boundaries only. */
export function cookieHeaderFrom(response) {
  const headers = response.headers
  let lines = []
  if (headers && typeof headers.getSetCookie === 'function') {
    lines = headers.getSetCookie()
  } else if (headers) {
    const raw = headers.get('set-cookie')
    if (raw) lines = [raw]
  }
  const jar = new Map()
  for (const rawLine of lines) {
    if (typeof rawLine !== 'string') continue
    for (const line of rawLine.split(/,(?=\s*[^;,=\s]+=)/)) {
      const first = line.split(';', 1)[0]
      const equals = first.indexOf('=')
      if (equals <= 0) continue
      const name = first.slice(0, equals).trim()
      const value = first.slice(equals + 1).trim()
      if (name !== '' && value !== '') jar.set(name, value)
    }
  }
  const preferred = jar.get('X-Cloudide-Tob-Session')
  if (preferred !== undefined) return `X-Cloudide-Tob-Session=${preferred}`
  return '' // Never forward unrelated cookies as a substitute for the console session.
}

export function parseCoreRange(coreJson, now) {
  if (!isObject(coreJson) || !isObject(coreJson.Data)) {
    throw new TraeMultiError('INVALID_CORE_DATA', '企业控制台未返回个人用量统计区间（Data 缺失）')
  }
  const data = coreJson.Data
  const missing = value => value === undefined || value === null || value === ''
    || finiteNumber(value) === 0 || (typeof value === 'string' && value.trim() === '0')
  let rangeFallback = false
  let startTime
  let endTime
  if (missing(data.ChatStartTime)) {
    startTime = now - DEFAULT_RANGE_MS
    rangeFallback = true
  } else {
    startTime = timestamp(data.ChatStartTime)
    if (startTime === undefined) throw new TraeMultiError('INVALID_CORE_DATA', '企业控制台返回的 ChatStartTime 无法识别')
  }
  if (missing(data.ChatEndTime)) {
    endTime = now
    rangeFallback = true
  } else {
    endTime = timestamp(data.ChatEndTime)
    if (endTime === undefined) throw new TraeMultiError('INVALID_CORE_DATA', '企业控制台返回的 ChatEndTime 无法识别')
  }
  if (endTime < startTime) {
    throw new TraeMultiError('INVALID_CORE_DATA', '企业控制台返回的统计区间无效（结束时间早于开始时间）')
  }
  const resetTime = missing(data.ResetTime) ? undefined : timestamp(data.ResetTime)
  return { startTime, endTime, ...(resetTime !== undefined ? { resetTime } : {}), rangeFallback }
}

/** B: paygo quota — sentinels (9999999999, -1, any negative) mean unlimited and NEVER sum. */
export function parsePaygoLedger(quotaJson) {
  if (!isObject(quotaJson) || !isObject(quotaJson.user_model_quota)) return undefined
  const quota = quotaJson.user_model_quota
  const raw = quota.paygo_currency_quota
  if (raw === undefined || raw === null || raw === '' || typeof raw === 'boolean') {
    return { available: false, unlimited: false, limit: null, used: null, usedKnown: false, remaining: null }
  }
  const value = finiteNumber(raw)
  if (value === undefined) {
    return { available: false, unlimited: false, limit: null, used: null, usedKnown: false, remaining: null }
  }
  const isUnlimited = value >= 9_999_999_999 || value < 0
  // Only read an explicit paygo-used field if upstream supplies a valid number;
  // NEVER borrow seat used cost as paygo used, and NEVER report a fake 0.
  const rawUsed = quota.paygo_used_currency_quota ?? quota.paygo_used_amount ?? quota.used_paygo_currency_quota
  const usedVal = finiteNumber(rawUsed)
  const usedKnown = usedVal !== undefined && usedVal >= 0
  const used = usedKnown ? usedVal : undefined
  return {
    available: true,
    unlimited: isUnlimited,
    // Critical: limit is null for unlimited so nobody can sum 9,999,999,999.
    limit: isUnlimited ? null : value,
    used: used !== undefined ? used : null,
    usedKnown,
    remaining: !isUnlimited ? Math.max(0, value - (usedKnown ? usedVal : 0)) : null,
    remainingKnown: !isUnlimited && usedKnown,
    ...(isUnlimited ? { label: '不限量' } : {}),
  }
}

/**
 * A: seat ledger — total = seat_pool_currency_quota, used = Σ total_cost_currency
 * over the core range. Missing cost fields are counted, never silently treated
 * as confirmed zero.
 */
export function buildSeatLedger({ quotaJson, coreJson, detailJson, now }) {
  if (!isObject(quotaJson) || !isObject(quotaJson.user_model_quota)) {
    return { available: false, reason: '企业控制台未返回个人席位额度（user_model_quota 缺失）' }
  }
  const rawTotal = quotaJson.user_model_quota.seat_pool_currency_quota
  const total = finiteNumber(rawTotal)
  if (total === undefined || total < 0) {
    return { available: false, reason: '企业控制台未返回有效的 seat_pool_currency_quota 席位额度' }
  }

  let range
  try {
    range = parseCoreRange(coreJson, now)
  } catch (error) {
    return { available: false, reason: publicError(error).message }
  }

  const hasDetail = isObject(detailJson) && (detailJson.items === undefined || detailJson.items === null || Array.isArray(detailJson.items))
  if (!hasDetail) {
    return { available: true, total, used: null, usedKnown: false, remaining: null, ...range, reason: '用量明细未提供，无法计算已用金额' }
  }
  const items = detailJson.items ?? []
  const byModel = new Map()
  let used = 0
  let missingCostItems = 0
  let negativeCost = 0
  for (let index = 0; index < items.length; index++) {
    const item = items[index]
    if (item === null) continue
    if (!isObject(item)) {
      return { available: false, total, reason: `用量明细第 ${index + 1} 条不是有效对象` }
    }
    const rawCost = item.total_cost_currency
    let cost
    if (rawCost === undefined || rawCost === null || (typeof rawCost === 'string' && rawCost.trim() === '') || typeof rawCost === 'boolean') {
      missingCostItems++
      cost = 0
    } else {
      cost = finiteNumber(rawCost)
      if (cost === undefined) {
        return { available: false, total, reason: `用量明细第 ${index + 1} 条的 total_cost_currency 无法识别` }
      }
    }
    used += cost
    if (cost < 0) negativeCost += cost
    const name = typeof item.model_name === 'string' && item.model_name.trim() !== ''
      ? item.model_name
      : typeof item.display_name === 'string' && item.display_name.trim() !== '' ? item.display_name : '未知模型'
    byModel.set(name, (byModel.get(name) || 0) + cost)
  }
  const models = [...byModel.entries()]
    .filter(([, cost]) => cost > 0)
    .map(([name, cost]) => ({ name, cost }))
    .sort((a, b) => b.cost - a.cost)

  const overage = Math.max(used - total, 0)
  return {
    available: true,
    total,
    used,
    usedKnown: missingCostItems === 0,
    missingCostItems,
    negativeCost,
    remaining: Math.max(total - used, 0),
    overage,
    // Percent is strictly this seat's own remaining/total — never mixed with B or C.
    ratio: total > 0 ? Math.min(1, Math.max(0, (total - used) / total)) : null,
    usedRatio: total > 0 ? used / total : null,
    ...range,
    sessionCount: items.filter(item => item !== null).length,
    models,
  }
}

function firstFinite(sources, keys) {
  for (const source of sources) {
    if (!isObject(source)) continue
    for (const key of keys) {
      if (source[key] === undefined || source[key] === null || typeof source[key] === 'boolean') continue
      const n = finiteNumber(source[key])
      if (n !== undefined) return n
    }
  }
  return undefined
}

function unwrapPackList(body) {
  if (!isObject(body)) return undefined
  const metaErr = isObject(body.ResponseMetadata) && isObject(body.ResponseMetadata.Error) ? body.ResponseMetadata.Error : undefined
  const code = finiteNumber(body.code ?? body.Code ?? metaErr?.Code ?? metaErr?.code)
  if (code !== undefined && code !== 0) {
    throw new TraeMultiError('PERSONAL_PACK_API_ERROR', `个人积分接口拒绝查询（code=${code}）`)
  }
  if (metaErr) throw new TraeMultiError('PERSONAL_PACK_API_ERROR', '个人积分接口返回错误')
  for (const candidate of [body.data, body.Data, body.Result, body.result, body]) {
    if (!isObject(candidate)) continue
    for (const key of ['user_entitlement_pack_list', 'userEntitlementPackList']) {
      if (Array.isArray(candidate[key])) return { list: candidate[key], root: candidate }
    }
  }
  return undefined
}

const LIMIT_KEYS = ['basic_usage_limit', 'basicUsageLimit', 'credits_limit', 'creditsLimit']
const USED_KEYS = ['basic_usage_amount', 'basicUsageAmount', 'credits_amount', 'creditsAmount']

/**
 * C: personal credit packs (gift / check-in / subscription packs).
 * Each pack stands on its own. Packs with different units, expiry dates or
 * incomplete fields are NEVER summed into a single percentage.
 */
export function parsePersonalPacks(body, now = Date.now()) {
  const unwrapped = unwrapPackList(body)
  if (!unwrapped) return { available: false, reason: '个人积分接口返回了无法识别的格式', packs: [] }
  const isDollar = unwrapped.root.is_dollar_usage_billing === true || unwrapped.root.isDollarUsageBilling === true
  const unit = isDollar ? 'currency' : 'credits'
  const packs = []
  let incompleteCount = 0

  for (let index = 0; index < unwrapped.list.length; index++) {
    const entry = unwrapped.list[index]
    if (!isObject(entry)) { incompleteCount++; continue }
    const base = entry.entitlement_base_info ?? entry.entitlementBaseInfo
    const baseObj = isObject(base) ? base : {}
    const extra = isObject(baseObj.product_extra ?? baseObj.productExtra) ? (baseObj.product_extra ?? baseObj.productExtra) : {}
    const subExtra = isObject(extra.subscription_extra ?? extra.subscriptionExtra) ? (extra.subscription_extra ?? extra.subscriptionExtra) : {}

    const endsAt = timestamp(
      baseObj.end_time ?? baseObj.endTime ?? entry.expire_time ?? entry.expireTime ?? entry.end_time,
    )
    if (endsAt !== undefined && endsAt <= now) continue // expired pack

    const quotas = [entry.quota, baseObj.quota, subExtra.quota].filter(isObject)
    const nestedQuota = quotas.map(q => (isObject(q.quota) ? q.quota : q))
    const limit = firstFinite([...quotas, ...nestedQuota], LIMIT_KEYS)
    if (limit === undefined) {
      // Upstream lists non-quota plan markers like display_desc "免费" (product_type 0) whose
      // quota object only contains feature flags. These are NOT missing-quota errors.
      const productType = finiteNumber(baseObj.product_type ?? baseObj.productType ?? entry.product_type)
      const isFreePlanMarker = (productType === 0 && limit === undefined) || entry.display_desc === '免费'
      if (!isFreePlanMarker) incompleteCount++
      continue
    }
    const isUnlimitedLimit = limit >= 9_999_999_999 || limit < 0
    const usageObj = isObject(entry.usage) ? entry.usage : {}
    let used = firstFinite([usageObj, ...quotas, ...nestedQuota], USED_KEYS)
    let hasUsed = used !== undefined && used >= 0
    let remaining = !isUnlimitedLimit && hasUsed ? Math.max(0, limit - used) : null

    // Upstream returns `usage: {}` on fresh/unconsumed packs and reports authoritative
    // remaining credits in `credit_category_summaries` (or total_balance for single-pack).
    // Use upstream's own numbers instead of guessing.
    if (!hasUsed) {
      const summaries = Array.isArray(unwrapped.root.credit_category_summaries) ? unwrapped.root.credit_category_summaries : []
      if (summaries.length === 1) {
        const rem = finiteNumber(summaries[0]?.remaining_credits ?? summaries[0]?.remainingCredits)
        const qTot = finiteNumber(summaries[0]?.quota_credits ?? summaries[0]?.quotaCredits)
        if (rem !== undefined && rem >= 0 && (qTot === undefined || Math.abs(rem - limit) < 1 || limit === qTot)) {
          remaining = Math.min(limit, Math.max(0, rem))
          used = Math.max(0, limit - remaining)
          hasUsed = true
        }
      }
    }

    const desc = entry.display_desc ?? entry.displayDesc ?? entry.name
    packs.push({
      id: String(entry.entitlement_id ?? entry.entitlementId ?? baseObj.entitlement_id ?? `${index}`),
      name: typeof desc === 'string' && desc.trim() ? desc.trim().slice(0, 80) : `积分包 ${index + 1}`,
      unit,
      limit: isUnlimitedLimit ? null : limit,
      unlimited: isUnlimitedLimit,
      limitKnown: true,
      usageKnown: hasUsed,
      used: hasUsed ? used : null,
      remaining: isUnlimitedLimit ? null : remaining,
      remainingPercent: !isUnlimitedLimit && hasUsed && limit > 0
        ? Math.min(1, Math.max(0, (limit - used) / limit))
        : null,
      ...(endsAt !== undefined ? { endsAt } : {}),
    })
  }

  // Authoritative upstream summary for the WHOLE personal-credit balance (credits only —
  // NEVER combined with seat or paygo books). Present even when pack limits are partial.
  const rawTotalBalance = unwrapped.root.total_balance ?? unwrapped.root.totalBalance
  const rawTotalQuota = unwrapped.root.total_quota ?? unwrapped.root.totalQuota
  const totalBalance = finiteNumber(rawTotalBalance)
  const totalQuota = finiteNumber(rawTotalQuota)
  const usageSummary = isObject(unwrapped.root.usage_summary) ? unwrapped.root.usage_summary : undefined
  const summary = totalBalance !== undefined || totalQuota !== undefined
    ? {
        totalBalance: totalBalance !== undefined ? totalBalance : null,
        totalQuota: totalQuota !== undefined ? totalQuota : null,
        consumedAmount: usageSummary ? finiteNumber(usageSummary.consumed_amount ?? usageSummary.consumedAmount) ?? null : null,
        remainingPercent: totalBalance !== undefined && totalQuota > 0 ? Math.min(1, Math.max(0, totalBalance / totalQuota)) : null,
        earliestExpireMs: (() => {
          const arr = Array.isArray(unwrapped.root.credit_category_summaries) ? unwrapped.root.credit_category_summaries : []
          const times = arr.map(c => finiteNumber(c?.earliest_expire_time_ms ?? c?.earliestExpireTimeMs)).filter(t => t && t > now)
          return times.length ? Math.min(...times) : undefined
        })(),
      }
    : undefined

  return {
    available: true,
    unit,
    summary,
    packs,
    packCount: packs.length,
    incompleteCount,
    fetchedAt: now,
  }
}

/** Fetch C using the account's model JWT (never its console cookie). */
export async function fetchPersonalPacks({ fetch, token, hosts, timeoutMs = DEFAULT_TIMEOUT_MS, now = Date.now }) {
  const tokenText = typeof token === 'string' ? token.trim() : ''
  if (!tokenText) return { available: false, reason: '尚未配置模型登录态（PAT 或 OAuth）', packs: [] }
  const fetchFn = typeof fetch === 'function' ? fetch : (url, init) => globalThis.fetch(url, init)
  const hostList = [...new Set((hosts && hosts.length ? hosts : [DEFAULT_PAY_HOST])
    .map(h => normalizeOrigin(h, DEFAULT_PAY_HOST))
    .filter(h => isTrustedTraeOrigin(h)))]
  if (hostList.length === 0) return { available: false, reason: '个人积分查询地址不是受信任的 TRAE 官方域名，已跳过', packs: [] }
  let lastError

  for (const host of hostList) {
    for (const path of IDE_PAY_PATHS) {
      try {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), timeoutMs)
        if (typeof timer.unref === 'function') timer.unref()
        let response
        try {
          response = await fetchFn(`${host}${path}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              accept: 'application/json',
              authorization: `Cloud-IDE-JWT ${tokenText}`,
              'x-cloudide-token': tokenText,
            },
            body: JSON.stringify({ require_usage: true }),
            redirect: 'manual',
            signal: controller.signal,
          })
        } finally {
          clearTimeout(timer)
        }
        const text = await response.text()
        const body = parseJson(text)
        if (!response.ok) {
          lastError = new TraeMultiError('PERSONAL_PACK_HTTP_ERROR', `个人积分查询失败（HTTP ${response.status}）`)
          continue
        }
        const parsed = parsePersonalPacks(body, now())
        if (parsed.available) return parsed
        lastError = new TraeMultiError('PERSONAL_PACK_FORMAT', parsed.reason || '个人积分返回格式无法识别')
      } catch (error) {
        lastError = error instanceof TraeMultiError ? error : new TraeMultiError('PERSONAL_PACK_NETWORK', '查询个人积分包网络失败')
      }
    }
  }
  return { available: false, reason: publicError(lastError).message, packs: [] }
}

/**
 * One account's isolated console session (X-Cloudide-Tob-Session only in memory).
 * Handles login coalescing, 30011 single relogin and generation-safe reset.
 */
export class ConsoleSessionEngine {
  constructor(options = {}) {
    this.consoleHost = normalizeOrigin(options.consoleHost, 'https://console.enterprise.trae.cn')
    if (!isTrustedTraeOrigin(this.consoleHost)) {
      throw new TraeMultiError('UNTRUSTED_HOST', '企业控制台地址必须是受信任的 TRAE 官方 HTTPS 域名')
    }
    this.timeoutMs = finiteNumber(options.timeoutMs) || DEFAULT_TIMEOUT_MS
    this.cacheTtlMs = (finiteNumber(options.cacheTtlSeconds) ?? 30) * 1000
    this.readCredentials = options.readCredentials
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    this.fetch = typeof options.fetch === 'function' ? options.fetch : (url, init) => globalThis.fetch(url, init)
    this.session = undefined
    this.cached = undefined
    this.pending = undefined
    this.loginPromise = undefined
    this.generation = 0
  }

  reset() {
    this.generation++
    this.session = undefined
    this.cached = undefined
    this.pending = undefined
    this.loginPromise = undefined
  }

  setHost(host) {
    const next = normalizeOrigin(host, this.consoleHost)
    if (!isTrustedTraeOrigin(next)) {
      throw new TraeMultiError('UNTRUSTED_HOST', '企业控制台地址必须是受信任的 TRAE 官方 HTTPS 域名')
    }
    if (next !== this.consoleHost) {
      this.consoleHost = next
      this.reset()
    }
  }

  async testConnection() {
    const credentials = await this.readCredentials()
    if (!credentials?.email || !credentials?.password) {
      return { ok: false, configured: false, error: { code: 'UNCONFIGURED', message: '尚未填写控制台邮箱和密码' } }
    }
    this.reset()
    try {
      const generation = this.generation
      const quotaJson = await this.callApi(PATH_QUOTA, {}, credentials, generation)
      const coreJson = await this.callApi(PATH_CORE, {}, credentials, generation)
      const now = this.now()
      const range = parseCoreRange(coreJson, now)
      const detailJson = await this.callApi(PATH_DETAIL, { start_time: range.startTime, end_time: range.endTime }, credentials, generation)
      const result = this.composeConsoleBooks(quotaJson, coreJson, detailJson, now)
      this.cached = { ...result, fetchedAt: now }
      return { ok: true, configured: true, result: this.cached }
    } catch (error) {
      return { ok: false, configured: true, error: publicError(error) }
    }
  }

  composeConsoleBooks(quotaJson, coreJson, detailJson, now) {
    return {
      seat: buildSeatLedger({ quotaJson, coreJson, detailJson, now }),
      paygo: parsePaygoLedger(quotaJson),
      fetchedAt: now,
    }
  }

  async get(force = false) {
    const credentials = await this.readCredentials()
    if (!credentials?.email || !credentials?.password) {
      if (this.session || this.cached) this.reset()
      return { state: 'unconfigured' }
    }
    if (!force && this.cached && this.now() - this.cached.fetchedAt < this.cacheTtlMs) {
      return { state: 'ready', value: this.cached }
    }
    if (this.pending !== undefined) return this.pending
    const generation = this.generation
    const pending = (async () => {
      try {
        const quotaJson = await this.callApi(PATH_QUOTA, {}, credentials, generation)
        const coreJson = await this.callApi(PATH_CORE, {}, credentials, generation)
        const now = this.now()
        const range = parseCoreRange(coreJson, now)
        const detailJson = await this.callApi(PATH_DETAIL, { start_time: range.startTime, end_time: range.endTime }, credentials, generation)
        const value = this.composeConsoleBooks(quotaJson, coreJson, detailJson, now)
        if (generation === this.generation) this.cached = value
        return { state: 'ready', value }
      } catch (error) {
        const publicFailure = publicError(error)
        return { state: 'error', error: publicFailure, value: this.cached ?? undefined }
      }
    })()
    this.pending = pending
    const clear = () => { if (this.pending === pending) this.pending = undefined }
    pending.then(clear, clear)
    return pending
  }

  async authenticate(credentials, generation) {
    if (generation !== this.generation) throw new TraeMultiError('CREDENTIALS_CHANGED', '账号凭据已更新，请重新读取')
    if (this.session) return this.session
    if (this.loginPromise === undefined) {
      const pending = this.performLogin(credentials, generation)
      this.loginPromise = pending
      const clear = () => { if (this.loginPromise === pending) this.loginPromise = undefined }
      pending.then(clear, clear)
    }
    return this.loginPromise
  }

  async performLogin(credentials, generation) {
    const { response, text } = await this.post(PATH_LOGIN, { Email: credentials.email, Password: credentials.password }, undefined)
    const body = parseJson(text)
    if (!isObject(body)) {
      throw new TraeMultiError('LOGIN_FAILED', `TRAE 企业控制台登录返回了无法解析的内容（HTTP ${response.status}）`)
    }
    const code = finiteNumber(body.code)
    if (code !== 0 || !response.ok) {
      const message = redactText(messageOf(body), [credentials.password])
      throw new TraeMultiError('LOGIN_FAILED', `TRAE 企业控制台登录失败：${message || `HTTP ${response.status}`}。请检查控制台邮箱与密码（仅查席位余额；SSO 账号不支持密码直登）。`)
    }
    const header = cookieHeaderFrom(response)
    if (!header) throw new TraeMultiError('LOGIN_FAILED', 'TRAE 企业控制台登录成功但未返回 X-Cloudide-Tob-Session 会话 Cookie')
    if (generation !== this.generation) throw new TraeMultiError('CREDENTIALS_CHANGED', '账号凭据已更新，请重新读取')
    this.session = header
    return header
  }

  async callApi(path, payload, credentials, generation) {
    let relogged = false
    for (;;) {
      const header = await this.authenticate(credentials, generation)
      const { response, text } = await this.post(path, payload, header)
      const body = parseJson(text)
      if (!isObject(body)) {
        throw new TraeMultiError('INVALID_RESPONSE', `企业控制台接口返回了无法解析的内容（${path}，HTTP ${response.status}）`)
      }
      const code = finiteNumber(body.code)
      if (code === NOT_LOGGED_IN) {
        // Only clear the cookie header that was rejected; concurrent refresh that already replaced it stays.
        if (this.session === header) this.session = undefined
        if (!relogged) {
          relogged = true
          continue
        }
        throw new TraeMultiError('SESSION_EXPIRED', '企业控制台登录会话已失效，自动重新登录后仍被拒绝（code=30011）')
      }
      if (!response.ok) {
        const message = redactText(messageOf(body), [credentials.password, header])
        throw new TraeMultiError('HTTP_ERROR', `企业控制台请求失败（HTTP ${response.status}${message ? `：${message}` : ''}）`, { status: response.status })
      }
      if (code !== 0) {
        const message = redactText(messageOf(body), [credentials.password, header])
        throw new TraeMultiError('API_ERROR', `企业控制台拒绝了请求（code=${code ?? '未知'}${message ? `：${message}` : ''}）`)
      }
      return body
    }
  }

  async post(path, payload, cookie) {
    const headers = { 'content-type': 'application/json', accept: 'application/json' }
    if (cookie) headers.cookie = cookie
    try {
      const response = await this.fetch(`${this.consoleHost}${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload ?? {}),
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
      })
      const text = await response.text()
      return { response, text }
    } catch (error) {
      if (error && (error.name === 'TimeoutError' || error.name === 'AbortError' || error.code === 'ABORT_ERR')) {
        throw new TraeMultiError('TIMEOUT', `请求企业控制台超时（${this.timeoutMs} ms）`)
      }
      throw new TraeMultiError('NETWORK_ERROR', '无法连接企业控制台，请检查网络或控制台地址')
    }
  }
}

/**
 * Combine A / B / C for one account into a display model WITHOUT mixing them.
 * `primary` is the ONLY thing a compact widget/footer line may show:
 *   - enterprise + console configured -> seat (A), or seat error / unconfigured message
 *   - enterprise + no console -> `missing-console` notice; C may be attached separately as non-seat info
 *   - personal -> personal packs (C), shown per pack
 */
export function buildAccountQuotaView({ account, consoleConfigured, consoleResult, personalPacks, now = Date.now(), seatBinding }) {
  const view = {
    accountId: account.id,
    edition: account.edition,
    fetchedAt: now,
    seat: undefined,
    paygo: undefined,
    personal: personalPacks,
    consoleConfigured: Boolean(consoleConfigured),
    seatBinding: seatBinding, // { checked, match?, reason? }
    primary: undefined,
  }

  if (consoleResult && consoleResult.value) {
    view.seat = consoleResult.value.seat
    view.paygo = consoleResult.value.paygo
  }

  if (account.edition === 'enterprise') {
    if (seatBinding && seatBinding.checked && seatBinding.match === false) {
      // CRITICAL: model token belongs to user X, but console cookie belongs to user Y.
      // Never present user Y's seat balance as user X's seat balance!
      view.seatMismatch = true
      view.primary = {
        kind: 'seat-mismatch',
        label: '席位归属不一致',
        detail: seatBinding.reason || '当前模型登录身份与企业控制台查询身份不是同一个成员（userId 不同）。为避免张冠李戴，这里不把该控制台席位余额算作本账号余额。',
        modelUserLabel: seatBinding.modelUserLabel,
        consoleUserLabel: seatBinding.consoleUserLabel,
        showConfigureAction: true,
      }
    } else if (!consoleConfigured) {
      // Enterprise account primary readout is ALWAYS the enterprise seat balance.
      // Without console credentials we NEVER substitute personal credits (e.g. the
      // 500-credit monthly gift pack) in the primary position — even labeled, showing
      // "500" where users expect seat ¥ confuses seat quota with personal credits.
      // Personal packs (if any) remain available separately in `view.personal` as reference only.
      view.primary = {
        kind: 'missing-console',
        label: '未配置控制台',
        detail: '企业账号需填写控制台邮箱密码才能查询企业席位余额（邮箱密码仅用于查余额，不能调模型）',
        showConfigureAction: true,
        nonSeatPacksAvailable: Boolean(personalPacks?.available),
      }
    } else if (consoleResult?.state === 'ready' && view.seat?.available) {
      view.primary = seatPrimary(view.seat, '企业席位')
    } else if (view.seat?.available) {
      view.stale = true
      view.primary = seatPrimary(view.seat, '企业席位')
      view.primary.stale = true
      if (consoleResult?.error?.message) view.errorMessage = consoleResult.error.message
    } else {
      const reason = consoleResult?.error?.message || view.seat?.reason || '席位余额读取失败'
      view.primary = {
        kind: 'error',
        label: '席位余额读取失败',
        detail: reason,
        code: consoleResult?.error?.code || view.seat?.code || 'SEAT_UNAVAILABLE',
      }
    }
  } else {
    // Personal account: primary book is C (personal credits), never mixed with seat.
    const pSummary = personalPacks?.available ? personalPacks.summary : undefined
    const packs = personalPacks?.available ? personalPacks.packs : []
    if (pSummary && pSummary.totalBalance !== null) {
      view.primary = {
        kind: 'personal-non-seat',
        label: '个人积分',
        remaining: pSummary.totalBalance,
        total: pSummary.totalQuota,
        remainingPercent: pSummary.remainingPercent,
        unit: personalPacks.unit,
        expireTime: pSummary.earliestExpireMs,
      }
    } else if (packs.length > 0) {
      const first = packs[0]
      view.primary = {
        kind: 'personal-packs',
        label: '个人积分',
        packCount: packs.length,
        unit: first.unit,
        pack: first,
        // Multiple packs are listed individually, never summed into one %.
        summaryText: packs.length === 1
          ? packSummaryText(first)
          : `${packs.length} 个积分包`,
      }
    } else if (personalPacks && personalPacks.available) {
      view.primary = { kind: 'personal-empty', label: '个人积分', detail: '当前没有可用的个人积分包' }
    } else {
      view.primary = {
        kind: 'personal-unavailable',
        label: '个人积分',
        detail: personalPacks?.reason || (view.seat?.available ? '个人积分暂未读取' : '需登录模型（PAT 或 OAuth）后读取个人积分'),
      }
      // If the user DID configure enterprise console on a personal account and seat data exists,
      // expose it under its own label (never silently blend).
      if (view.seat?.available) {
        view.primary = { ...seatPrimary(view.seat, '企业席位（控制台）'), note: '个人积分不可用，当前显示该账号绑定的企业席位账本' }
      }
    }
  }
  return view
}

function seatPrimary(seat, label) {
  return {
    kind: 'seat',
    label,
    total: seat.total,
    used: seat.used,
    usedKnown: seat.usedKnown !== false,
    missingCostItems: seat.missingCostItems || 0,
    remaining: seat.remaining,
    remainingPercent: seat.ratio,
    resetTime: seat.resetTime,
    summaryText: `¥${formatMoney(seat.remaining)} 剩余`,
  }
}

export function packSummaryText(pack) {
  const symbol = pack.unit === 'currency' ? '¥' : ''
  if (pack.unlimited) return '不限量'
  if (pack.remaining !== null) return `剩 ${symbol}${formatMoney(pack.remaining)}`
  if (pack.limit !== null) return `上限 ${symbol}${formatMoney(pack.limit)}`
  return '额度未提供'
}

export function formatMoney(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  if (Math.abs(value) >= 1000) return value.toFixed(0)
  if (Number.isInteger(value)) return String(value)
  return value.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')
}
