/**
 * Tiny shared helpers for cai (zero dependencies, safe to import anywhere).
 * Previously each module carried its own copy of these one-liners.
 */

import { hostname } from 'node:os'

export const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value)

/** First defined, non-null, non-empty string among `keys` of `obj`. */
export function pick(obj, keys) {
  if (!isObject(obj)) return undefined
  for (const key of keys) {
    const v = obj[key]
    if (v !== undefined && v !== null && v !== '') return v
  }
  return undefined
}

/** Short host name sent upstream as `DeviceName`; never the FQDN. */
export function safeHostname(fallback = 'DESKTOP') {
  try {
    return hostname().split('.')[0] || fallback
  } catch {
    return fallback
  }
}

/**
 * Normalize an origin-like string. Accepts bare hosts (`api.trae.cn`), adds
 * `https://` when no scheme is present, and falls back when unparsable.
 */
export function normalizeOrigin(value, fallback) {
  let text = typeof value === 'string' ? value.trim() : ''
  if (text === '') text = fallback
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `https://${text}`
  try {
    const url = new URL(text)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return fallback
    if (!url.hostname) return fallback
    return url.origin
  } catch {
    return fallback
  }
}
