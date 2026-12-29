/**
 * Credential storage for cai on top of DSH's `ctx.credentials`.
 *
 * Two key spaces (per dsh-credentials 0.4 contract):
 *  - Reference names (`TRAE_MULTI_<KEY>_PAT`, `..._CONSOLE_EMAIL`, `..._CONSOLE_PASSWORD`)
 *    via resolve / describe / set / unset. Resolved per operation.
 *  - Grant records for OAuth token bundles (`dsh-trae-multi/<accountid>-oauth`)
 *    via readRecord / modifyRecord / deleteRecord. Record key segments are
 *    lowercase hyphenated identifiers only.
 *
 * Never returns raw secret values to callers that serialize state to the UI;
 * `describeAccountCredentials` returns presence/source/expiresAt only.
 */

import { maskEmail } from './errors.js'
import { oauthRecordId } from './accounts.js'
import { isObject } from './util.js'

// Stable internal record scope (kept as dsh-trae-multi so existing OAuth records survive upgrades).
export const RECORD_OWNER = 'dsh-trae-multi'

export function makeRecordKey(accountId) {
  // `<scope>/<id>` where both segments match /^[a-z][a-z0-9-]*$/.
  return `${RECORD_OWNER}/${oauthRecordId(accountId)}`
}

/** Parse JWT payload safely (no verification, only for exp/user metadata). */
export function decodeJwtPayload(token) {
  if (typeof token !== 'string') return undefined
  const parts = token.split('.')
  if (parts.length !== 3) return undefined
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    if (isObject(payload) && typeof payload.data === 'string') {
      try { payload.data = JSON.parse(payload.data) } catch { /* keep string */ }
    }
    return isObject(payload) ? payload : undefined
  } catch {
    return undefined
  }
}

export function isJwt(token) {
  return typeof token === 'string' && /^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(token.trim())
}

export function parseTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value < 1e12 ? value * 1000 : value
  if (typeof value === 'string' && value.trim() !== '') {
    const text = value.trim()
    if (/^\d+(\.\d+)?$/.test(text)) return parseTimestampMs(Number(text))
    const parsed = Date.parse(text)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return undefined
}

export function jwtExpiryMs(token) {
  const claims = decodeJwtPayload(token)
  const exp = claims?.exp
  if (typeof exp === 'number' && Number.isFinite(exp) && exp > 0) return exp * 1000
  return undefined
}

/**
 * Wrap a DSH `credentials` service (or a test double implementing its subset).
 */
export class CredentialStore {
  constructor(credentials, options = {}) {
    if (!credentials) throw new TypeError('CredentialStore requires a credentials service')
    this.credentials = credentials
    this.env = options.env ?? (typeof process !== 'undefined' ? process.env : {})
  }

  async readRef(ref) {
    if (typeof ref !== 'string' || !ref) return undefined
    if (typeof this.credentials.resolve === 'function') {
      const hit = await this.credentials.resolve(ref)
      if (hit && typeof hit.value === 'string' && hit.value !== '') return { value: hit.value, source: hit.source || 'store' }
      // `resolve` is authoritative for ambient layers too; only fall back to process.env
      // when the service exposes neither resolve nor ambient fallback (test stubs).
      if (typeof this.credentials.describe === 'function') return undefined
    }
    const envVal = this.env?.[ref]
    return typeof envVal === 'string' && envVal !== '' ? { value: envVal, source: 'env' } : undefined
  }

  async describeRef(ref) {
    if (typeof this.credentials.describe === 'function') {
      try {
        const info = await this.credentials.describe(ref)
        return {
          ref,
          configured: info?.configured === true,
          ...(typeof info?.source === 'string' && info.source ? { source: info.source } : {}),
          writable: info?.writable !== false,
        }
      } catch {
        return { ref, configured: false, writable: false }
      }
    }
    const hit = await this.readRef(ref)
    return { ref, configured: Boolean(hit), ...(hit ? { source: hit.source } : {}), writable: true }
  }

  async writeRef(ref, value) {
    if (typeof value !== 'string' || value === '') throw new TypeError('凭据值不能为空；如需移除请使用清除操作')
    if (typeof this.credentials.set !== 'function') throw new Error('凭据服务不支持写入 set')
    await this.credentials.set(ref, value)
  }

  async removeRef(ref) {
    if (typeof this.credentials.unset !== 'function') return
    await this.credentials.unset(ref)
  }

  // ---- PAT (model login) ----

  /**
   * Effective PAT for an account. Priority:
   *   1. Account's own patRef (TRAE_MULTI_<KEY>_PAT)
   *   2. If user saved a PAT via ref but OAuth is also present: OAuth vs PAT preference
   *      is controlled by `preferredLogin` on the account's OAuth record (defaults to pat).
   */
  async readPat(account) {
    if (!account) return undefined
    const own = await this.readRef(account.patRef)
    if (own) return { ...own, via: 'pat' }
    return undefined
  }

  async savePat(account, pat) {
    const trimmed = String(pat || '').trim()
    if (!trimmed) throw new TypeError('PAT 不能为空')
    await this.writeRef(account.patRef, trimmed)
    // Mark PAT as the preferred model login without discarding OAuth tokens.
    await this.modifyOAuthRecord(account.id, current => ({
      payload: {
        ...(current || {}),
        preferredLogin: 'pat',
        updatedAt: Date.now(),
      },
    }))
    return trimmed
  }

  async clearPat(account) {
    await this.removeRef(account.patRef)
  }

  // ---- OAuth grant records ----

  async readOAuthRecord(accountId) {
    if (typeof this.credentials.readRecord !== 'function') return undefined
    const key = makeRecordKey(accountId)
    const record = await this.credentials.readRecord(key)
    if (!record || record.kind !== 'grant' || !isObject(record.payload)) return undefined
    return { key, payload: record.payload }
  }

  async writeOAuthRecord(accountId, payload) {
    if (typeof this.credentials.modifyRecord !== 'function') throw new Error('凭据服务不支持 modifyRecord')
    const key = makeRecordKey(accountId)
    await this.credentials.modifyRecord(key, async () => ({
      kind: 'grant',
      payload: JSON.parse(JSON.stringify(payload)),
    }))
  }

  /**
   * Atomic read-modify-write used for refresh-token rotation.
   * `mutate(currentPayload)` returns `{ payload, result }`; inside the lock we
   * re-read the latest stored payload so a concurrent refresh that already
   * rotated the refresh token is NEVER overwritten by our stale token.
   */
  async modifyOAuthRecord(accountId, mutate) {
    if (typeof this.credentials.modifyRecord !== 'function') throw new Error('凭据服务不支持 modifyRecord')
    const key = makeRecordKey(accountId)
    let capturedResult
    const after = await this.credentials.modifyRecord(key, async current => {
      const currentPayload = current && current.kind === 'grant' && isObject(current.payload) ? current.payload : undefined
      const decision = await mutate(currentPayload)
      if (!decision || !decision.payload) {
        capturedResult = decision ? decision.result : undefined
        return undefined // leave unchanged
      }
      capturedResult = decision.result
      return { kind: 'grant', payload: JSON.parse(JSON.stringify(decision.payload)) }
    })
    return { payload: after?.payload, result: capturedResult }
  }

  async deleteOAuthRecord(accountId) {
    if (typeof this.credentials.deleteRecord !== 'function') return
    await this.credentials.deleteRecord(makeRecordKey(accountId))
  }

  // ---- Console e-mail + password (seat balance only) ----

  async readConsoleCredentials(account) {
    if (!account) return { email: undefined, password: undefined }
    const [emailHit, passHit] = await Promise.all([this.readRef(account.consoleEmailRef), this.readRef(account.consolePasswordRef)])
    return {
      email: emailHit?.value?.trim() || undefined,
      // Preserve password byte-for-byte.
      password: passHit?.value !== undefined && passHit.value !== '' ? passHit.value : undefined,
    }
  }

  async saveConsoleCredentials(account, email, password) {
    const cleanEmail = String(email || '').trim()
    const hasPass = typeof password === 'string' && password !== ''
    if (!cleanEmail && !hasPass) throw new TypeError('请填写控制台邮箱和密码')
    // Explicit save always writes to this account's OWN refs and clears borrow links.
    if (cleanEmail) await this.writeRef(account.consoleEmailRef, cleanEmail)
    if (hasPass) await this.writeRef(account.consolePasswordRef, password)
    const effectiveEmail = cleanEmail || (await this.readRef(account.consoleEmailRef))?.value
    if (!effectiveEmail) throw new TypeError('请填写控制台邮箱')
  }

  async clearConsoleCredentials(account) {
    await Promise.all([
      this.removeRef(account.consoleEmailRef),
      this.removeRef(account.consolePasswordRef),
    ])
  }

  /**
   * Safe-to-serialize credential status per account — NEVER contains PAT,
   * password, token, refreshToken or cookie values.
   */
  async describeAccountCredentials(account) {
    const [patInfo, emailInfo, passInfo, oauth] = await Promise.all([
      this.describeRef(account.patRef),
      this.describeRef(account.consoleEmailRef),
      this.describeRef(account.consolePasswordRef),
      this.readOAuthRecord(account.id),
    ])

    const p = oauth?.payload
    const oauthConfigured = Boolean(p && (p.token || p.refreshToken))
    const tokenExp = oauthConfigured ? (parseTimestampMs(p.expiresAt) ?? jwtExpiryMs(p.token)) : undefined
    const hasPat = patInfo.configured

    // Which model credential is active: explicit preference or PAT by default when present.
    const pref = p?.preferredLogin === 'pat' || p?.preferredLogin === 'oauth' ? p.preferredLogin : undefined
    let modelLoginSource = 'none'
    if (oauthConfigured && hasPat) {
      if (pref === 'pat') modelLoginSource = 'pat'
      else if (pref === 'oauth') modelLoginSource = 'oauth'
      else modelLoginSource = 'pat'
    } else if (oauthConfigured) modelLoginSource = 'oauth'
    else if (hasPat) modelLoginSource = 'pat'

    // Only the e-mail is read back (for masked display); the password value is never loaded here.
    const emailConfigured = emailInfo.configured
    const passwordConfigured = passInfo.configured
    const consoleReady = emailConfigured && passwordConfigured
    let emailMasked
    if (emailConfigured) {
      emailMasked = maskEmail((await this.readRef(account.consoleEmailRef))?.value || '')
    }
    return {
      model: {
        loggedIn: modelLoginSource !== 'none',
        source: modelLoginSource, // 'none' | 'pat' | 'oauth'
        pat: {
          ...patInfo,
        },
        oauth: oauthConfigured ? {
          configured: true,
          userId: p.userId ? String(p.userId) : undefined,
          username: p.username ? String(p.username) : undefined,
          emailMasked: p.email ? maskEmail(String(p.email)) : undefined,
          host: p.host ? String(p.host) : undefined,
          apiHost: p.apiHost ? String(p.apiHost) : undefined,
          expiresAt: tokenExp,
          hasRefreshToken: Boolean(p.refreshToken),
          updatedAt: Number.isFinite(p.updatedAt) ? p.updatedAt : undefined,
        } : { configured: false },
      },
      console: {
        configured: consoleReady,
        partial: (emailConfigured || passwordConfigured) && !consoleReady,
        emailConfigured,
        passwordConfigured,
        ...(emailMasked ? { emailMasked } : {}),
        writable: emailInfo.writable !== false && passInfo.writable !== false,
      },
    }
  }
}
