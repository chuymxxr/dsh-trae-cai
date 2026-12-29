/**
 * Shared error type and secret-safe diagnostics for cai.
 *
 * Every error that can cross into UI state, HTTP responses, model failure
 * chunks, or logs passes through redactText so PATs, JWTs, refresh tokens,
 * passwords and session cookies never leak.
 */

export class TraeMultiError extends Error {
  constructor(code, message, options) {
    super(String(message || code), options)
    this.name = 'TraeMultiError'
    this.code = typeof code === 'string' && code !== '' ? code : 'UNKNOWN'
    if (options && Number.isInteger(options.status) && options.status >= 100 && options.status <= 599) {
      this.status = options.status
    }
    // dsh-llm's normalizeLlmFailure preserves an own `failure` data snapshot
    // whose `code` matches the error's own `code` property, without requiring
    // instanceof HarnessError (so we do not need a runtime package import).
    this.failure = Object.freeze({
      message: this.message,
      code: this.code,
      ...(this.status !== undefined ? { status: this.status } : {}),
      ...(options && typeof options.providerRetryAfterMs === 'number' && options.providerRetryAfterMs > 0
        ? { providerRetryAfterMs: options.providerRetryAfterMs }
        : {}),
    })
  }
}

const JWT_RE = /\beyJ[\w-]{8,}\.[\w-]{6,}\.[\w-]{6,}\b/g
const COOKIE_ASSIGN_RE = /\b(X-Cloudide-Tob-Session|Cloud-IDE-JWT|x-cloudide-token)\s*[=:]\s*[^\s;,"]+/gi
const BEARER_RE = /\b(Bearer|Cloud-IDE-JWT)\s+[^\s,;"]{12,}/gi
const LONG_TOKEN_RE = /\b[A-Za-z0-9_-]{44,}\b/g

/** Mask an e-mail address for display (e.g. `zh***@example.com`). */
export function maskEmail(email) {
  if (typeof email !== 'string') return ''
  const trimmed = email.trim()
  const at = trimmed.indexOf('@')
  if (at <= 0) return trimmed ? `${trimmed.slice(0, 1)}***` : ''
  const local = trimmed.slice(0, at)
  const domain = trimmed.slice(at + 1)
  const visible = local.slice(0, Math.min(2, local.length))
  return `${visible}***@${domain}`
}

/**
 * Redact secrets from arbitrary text. `extraSecrets` lets callers pass the
 * currently loaded PAT / password / token values for exact substring removal.
 */
export function redactText(input, extraSecrets) {
  let text = typeof input === 'string' ? input : String(input ?? '')
  if (Array.isArray(extraSecrets)) {
    for (const secret of extraSecrets) {
      if (typeof secret === 'string' && secret.length >= 6) {
        text = text.split(secret).join('<redacted>')
      }
    }
  }
  text = text
    .replace(COOKIE_ASSIGN_RE, '$1=<redacted>')
    .replace(BEARER_RE, '$1 <redacted>')
    .replace(JWT_RE, '<jwt redacted>')
    .replace(LONG_TOKEN_RE, (match) => `${match.slice(0, 4)}…(${match.length})`)
  // Collapse whitespace and cap length so upstream pages never flood UI state.
  return text.replace(/\s+/g, ' ').trim().slice(0, 400)
}

/** Public error shape for state endpoints and UI notices. */
export function publicError(error, extraSecrets) {
  if (error instanceof TraeMultiError || (error && typeof error.code === 'string' && typeof error.message === 'string')) {
    return { code: String(error.code).slice(0, 60), message: redactText(error.message, extraSecrets) }
  }
  const message = error instanceof Error ? error.message : String(error)
  return { code: 'UNEXPECTED_ERROR', message: redactText(message, extraSecrets) }
}
