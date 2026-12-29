/**
 * Account model, normalization, credential reference naming and UI preferences.
 *
 * Config only ever holds non-secret fields (labels, editions, endpoints,
 * credential *reference names*, enabledModelIds, UI toggles). Secret values
 * live in DSH's credential store (refs or `grant` records) — never in config.
 */

import { isObject, normalizeOrigin } from './util.js'

export const PROVIDER_PREFIX = 'trae-multi-'

export const DEFAULT_ENTERPRISE_API_HOST = 'https://api.enterprise.trae.cn'
export const DEFAULT_ENTERPRISE_CONSOLE_HOST = 'https://console.enterprise.trae.cn'
export const DEFAULT_PERSONAL_API_HOST = 'https://api.trae.cn'
export const DEFAULT_PERSONAL_GATEWAY_HOST = 'https://trae-api-cn.mchost.guru'
export const DEFAULT_PERSONAL_LOGIN_HOST = 'https://www.trae.cn'

export const ACCOUNT_KEY_RE = /^[a-z0-9]{3,24}$/
export const ENV_REF_RE = /^[A-Z_][A-Z0-9_]*$/
// Re-exported for callers that already import it from this module.
export { normalizeOrigin }

/** Generate a lowercase hyphen-safe account key (suffix of provider route & credential refs). */
export function randomAccountKey(randomBytesFn) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  let bytes = typeof randomBytesFn === 'function' ? randomBytesFn(8) : undefined
  if (!bytes) {
    const buf = new Uint8Array(8)
    if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(buf)
    else for (let i = 0; i < buf.length; i++) buf[i] = Math.floor(Math.random() * 256)
    bytes = buf
  }
  let out = 'a'
  for (let i = 0; i < 10 && i < bytes.length; i++) out += alphabet[bytes[i] % alphabet.length]
  return out
}

export function accountIdForKey(key) {
  return `acc_${key}`
}

export function accountKeyFromId(accountId) {
  return String(accountId || '').replace(/^acc_/, '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 24) || 'default'
}

/** Route id registered in `ctx.llm` for one account: `trae-multi-<key>`. */
export function providerRouteForKey(key) {
  return `${PROVIDER_PREFIX}${key}`
}

/**
 * Map a provider route back to our account id.
 * Returns:
 *   - `{ kind: 'account', accountId }` for `trae-multi-<key>`
 *   - `null` when the route does not belong to this plugin
 */
export function resolveRouteOwner(provider, accounts) {
  if (typeof provider !== 'string') return null
  if (!provider.startsWith(PROVIDER_PREFIX)) return null
  const suffix = provider.slice(PROVIDER_PREFIX.length)
  if (!suffix) return null
  const list = Array.isArray(accounts) ? accounts : []
  for (const account of list) {
    if (account.key === suffix || providerRouteForKey(account.key) === provider) {
      return { kind: 'account', accountId: account.id }
    }
  }
  return null
}

/**
 * Whether an origin is an official TRAE HTTPS origin that credentials may be sent to.
 * Used to prevent callback query strings or stored fields from redirecting tokens elsewhere.
 */
export function isTrustedTraeOrigin(value) {
  if (typeof value !== 'string' || !value) return false
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:') return false
    const host = url.hostname.toLowerCase()
    return host === 'trae.cn' || host.endsWith('.trae.cn') || host === 'trae-api-cn.mchost.guru'
  } catch {
    return false
  }
}

/** Default upstream endpoints for one edition (single source of truth). */
export function editionDefaults(edition) {
  const isEnterprise = edition !== 'personal'
  return {
    apiHost: isEnterprise ? DEFAULT_ENTERPRISE_API_HOST : DEFAULT_PERSONAL_API_HOST,
    gatewayHost: isEnterprise ? DEFAULT_ENTERPRISE_API_HOST : DEFAULT_PERSONAL_GATEWAY_HOST,
    consoleHost: isEnterprise ? DEFAULT_ENTERPRISE_CONSOLE_HOST : DEFAULT_PERSONAL_LOGIN_HOST,
    loginHost: isEnterprise ? DEFAULT_ENTERPRISE_CONSOLE_HOST : DEFAULT_PERSONAL_LOGIN_HOST,
  }
}

export function normalizeAccountKey(rawKey, accountId, fallbackIndex = 0) {
  const fromKey = typeof rawKey === 'string' ? rawKey.toLowerCase().replace(/[^a-z0-9]/g, '') : ''
  if (ACCOUNT_KEY_RE.test(fromKey)) return fromKey
  const fromId = accountKeyFromId(accountId)
  if (ACCOUNT_KEY_RE.test(fromId)) return fromId
  return `acc${String(fallbackIndex + 1).padStart(2, '0')}`
}

/** Per-account credential reference names (env-style, unique per account). */
export function credentialRefsForKey(key) {
  const prefix = `TRAE_MULTI_${key.toUpperCase()}`
  return {
    pat: `${prefix}_PAT`,
    consoleEmail: `${prefix}_CONSOLE_EMAIL`,
    consolePassword: `${prefix}_CONSOLE_PASSWORD`,
  }
}

/** OAuth record id segment (lowercase + hyphens + digits only, per dsh-credentials KEY_SEGMENT_PATTERN). */
export function oauthRecordId(accountId) {
  let clean = String(accountId || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  if (!clean) clean = 'default'
  // Official KEY_SEGMENT_PATTERN is /^[a-z][a-z0-9-]*$/ (must start with a letter).
  if (!/^[a-z]/.test(clean)) clean = `a${clean}`
  return `${clean.slice(0, 60)}-oauth`
}

export const DEFAULT_UI_PREFERENCES = Object.freeze({
  // Account switcher / balance chip in the composer is OFF by default (user opt-in via updateUi).
  showComposerWidget: false,
  showAccount: true,
  showBalance: true,
  showReset: false,
  composerPosition: 'inputRight',
})

function normalizeModelEntry(raw) {
  if (!isObject(raw) || typeof raw.id !== 'string' || !raw.id.trim()) return null
  const efforts = Array.isArray(raw.efforts) ? raw.efforts.filter(e => typeof e === 'string' && e) : []
  const contextWindow = Number.isFinite(Number(raw.contextWindow)) && Number(raw.contextWindow) > 0 ? Math.round(Number(raw.contextWindow)) : 200000
  const outputTokens = Number.isFinite(Number(raw.outputTokens)) && Number(raw.outputTokens) > 0 ? Math.round(Number(raw.outputTokens)) : undefined
  return {
    id: raw.id.trim(),
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : raw.id.trim(),
    configName: typeof raw.configName === 'string' && raw.configName ? raw.configName : raw.id.trim(),
    key: typeof raw.key === 'string' && raw.key ? raw.key : `${raw.configName || raw.id}__dev`,
    ...(raw.wireFunction && typeof raw.wireFunction === 'string' ? { wireFunction: raw.wireFunction } : {}),
    contextWindow,
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    efforts,
    ...(raw.defaultEffort && typeof raw.defaultEffort === 'string' ? { defaultEffort: raw.defaultEffort } : {}),
    multimodal: raw.multimodal === true,
    maxMode: raw.maxMode === true,
    maxMarker: raw.maxMarker === true,
    ...(raw.usage ? { usage: String(raw.usage) } : {}),
    ...(raw.channel === 'llm_raw_chat' || raw.channel === 'llm_utils_chat' ? { channel: raw.channel } : {}),
    ...(typeof raw.catalogHost === 'string' && raw.catalogHost ? { catalogHost: raw.catalogHost } : {}),
    ...(Number.isFinite(Number(raw.configSource)) ? { configSource: Number(raw.configSource) } : {}),
    ...(typeof raw.provider === 'string' ? { provider: raw.provider } : {}),
    ...(raw.isNew === true ? { isNew: true } : {}),
  }
}

export function normalizeAccount(raw, index = 0) {
  if (!isObject(raw)) return null
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : accountIdForKey(randomAccountKey())
  const key = normalizeAccountKey(raw.key, id, index)
  const edition = raw.edition === 'personal' ? 'personal' : 'enterprise'
  const isEnterprise = edition === 'enterprise'
  const refs = credentialRefsForKey(key)
  const refOr = (value, fallback) => typeof value === 'string' && ENV_REF_RE.test(value) ? value : fallback
  const defaults = editionDefaults(edition)

  const enabledModelIds = Array.isArray(raw.enabledModelIds)
    ? [...new Set(raw.enabledModelIds.filter(v => typeof v === 'string' && v.trim() !== '').map(v => v.trim()))]
    : []
  const catalogModels = Array.isArray(raw.catalogModels)
    ? raw.catalogModels.map(normalizeModelEntry).filter(Boolean)
    : []

  return {
    id,
    key,
    label: typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim().slice(0, 60) : (isEnterprise ? '企业账号' : '个人账号'),
    labelCustom: raw.labelCustom === true,
    edition,
    enabled: raw.enabled !== false,
    apiHost: normalizeOrigin(raw.apiHost, defaults.apiHost),
    gatewayHost: normalizeOrigin(raw.gatewayHost, defaults.gatewayHost),
    consoleHost: normalizeOrigin(raw.consoleHost, defaults.consoleHost),
    loginHost: normalizeOrigin(raw.loginHost, defaults.loginHost),
    // Model credential references (non-secret names).
    patRef: refOr(raw.patRef, refs.pat),
    consoleEmailRef: refOr(raw.consoleEmailRef, refs.consoleEmail),
    consolePasswordRef: refOr(raw.consolePasswordRef, refs.consolePassword),
    // Model selection: enabledModelIds only takes effect after catalogInitialized = true.
    enabledModelIds,
    catalogModels,
    catalogInitialized: raw.catalogInitialized === true,
    catalogFetchedAt: Number.isFinite(Number(raw.catalogFetchedAt)) && Number(raw.catalogFetchedAt) > 0 ? Number(raw.catalogFetchedAt) : 0,
    modelSource: typeof raw.modelSource === 'string' ? raw.modelSource : '',
  }
}

export function normalizeUiPreferences(raw) {
  const obj = isObject(raw) ? raw : {}
  const defaults = DEFAULT_UI_PREFERENCES
  const bool = key => typeof obj[key] === 'boolean' ? obj[key] : defaults[key]
  return {
    showComposerWidget: bool('showComposerWidget'),
    showAccount: bool('showAccount'),
    showBalance: bool('showBalance'),
    showReset: bool('showReset'),
    composerPosition: obj.composerPosition === 'composerDock' ? 'composerDock' : 'inputRight',
  }
}

export function providerDisplayName(account) {
  const tag = account.edition === 'enterprise' ? '（企业）' : '（个人）'
  return `TRAE · ${account.label}${tag}`
}

export function makeAccountDraft(edition = 'enterprise', existingAccounts = []) {
  const used = new Set((existingAccounts || []).map(a => a.key))
  let key = randomAccountKey()
  while (used.has(key)) key = randomAccountKey()
  return normalizeAccount({
    id: accountIdForKey(key),
    key,
    label: edition === 'enterprise' ? `企业账号 ${existingAccounts.length + 1}` : `个人账号 ${existingAccounts.length + 1}`,
    edition,
    enabled: true,
    enabledModelIds: [],
    catalogModels: [],
  }, existingAccounts.length)
}
