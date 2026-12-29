import crypto from 'node:crypto'

/**
 * Per-account model token manager (PAT / JWT / OAuth).
 *
 * Isolation guarantees:
 *  - Every account has its own `AccountTokenManager` instance with its own JWT
 *    memory cache and in-flight refresh promise (`pending`). No token cache is
 *    ever shared across account ids.
 *  - OAuth token refresh uses `modifyRecord` (cross-process exclusive lock)
 *    for read-decide-replace: inside the lock we re-read the stored record and
 *    only call upstream refresh when the currently stored token still needs
 *    refreshing. A rotated refresh token from another writer is never clobbered.
 *  - OAuth refresh targets the callback's trusted TRAE `host` (verified against
 *    official HTTPS origins so a token can never be posted to an arbitrary host),
 *    typically `https://console.enterprise.trae.cn`.
 *  - Error messages are passed through `redactText` with the known secrets so
 *    a PAT/JWT echoed by upstream can never surface in logs or UI.
 */

import { TraeMultiError, redactText } from './errors.js'
import { decodeJwtPayload, isJwt, jwtExpiryMs, parseTimestampMs } from './credentials.js'
import { isTrustedTraeOrigin } from './accounts.js'
import { isObject, pick } from './util.js'

export const EXCHANGE_PATH = '/cloudide/api/v3/trae/oauth/ExchangeToken'
export const USER_INFO_PATH = '/cloudide/api/v3/trae/GetUserInfo'
export const PAT_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'
export const OAUTH_CLIENT_ID = 'ono9krqynydwx5'
export const REFRESH_SKEW_MS = 5 * 60 * 1000 // refresh when <5 min to expiry (unless token has no known expiry)

export function sessionFromToken(token, expiryHint, extra = {}) {
  const claims = decodeJwtPayload(token)
  const data = isObject(claims?.data) ? claims.data : undefined
  const expiry = parseTimestampMs(expiryHint) ?? parseTimestampMs(claims?.exp)
  const expiresAt = expiry ?? Date.now() + 60 * 60 * 1000
  const name = data ? pick(data, ['username', 'user_name', 'UserName', 'Username', 'screen_name', 'ScreenName', 'name', 'Name', 'nickname']) : undefined
  return {
    token,
    expiresAt,
    expiryKnown: expiry !== undefined,
    ...(data && typeof data.email === 'string' ? { email: data.email } : {}),
    ...(typeof name === 'string' && name.trim() ? { name: name.trim() } : {}),
    ...(claims && typeof claims.user_id === 'string' ? { userId: claims.user_id } : {}),
    ...(data && (data.user_id || data.UserID) ? { userId: String(data.user_id ?? data.UserID) } : {}),
    ...extra,
  }
}

/** Unwrap OAuth / PAT token responses supporting {Result}, {Data}, {OauthToken}, {Token}. */
export function unwrapExchangeBody(body) {
  if (!isObject(body)) return { error: '响应不是 JSON 对象' }
  const meta = isObject(body.ResponseMetadata) ? body.ResponseMetadata : undefined
  const metaError = meta && isObject(meta.Error) ? meta.Error : undefined
  if (metaError) {
    const code = pick(metaError, ['Code', 'code'])
    const message = pick(metaError, ['Message', 'message'])
    return { error: `${code || ''} ${message || ''}`.trim() || '上游拒绝' }
  }
  if (typeof body.code === 'number' && body.code !== 0) {
    const message = pick(body, ['message', 'msg']) || ''
    return { error: `${body.code} ${message}`.trim() }
  }
  for (const candidate of [body.Result, body.Data, body.data, body.result, body]) {
    if (!isObject(candidate)) continue
    const inner = isObject(candidate.OauthToken) ? candidate.OauthToken : isObject(candidate.Token) && typeof candidate.Token !== 'string' ? candidate.Token : candidate
    const token = pick(inner, ['Token', 'token', 'AccessToken', 'access_token', 'accessToken'])
    if (typeof token === 'string' && token.length > 10) {
      return {
        token,
        refreshToken: pick(inner, ['RefreshToken', 'refresh_token', 'refreshToken']),
        expiry: pick(inner, ['TokenExpireAt', 'token_expire_at', 'ExpiredAt', 'expires_at', 'ExpireAt']),
        refreshExpiry: pick(inner, ['RefreshExpireAt', 'refresh_expire_at', 'refreshExpireAt']),
      }
    }
  }
  const message = pick(metaError ?? body, ['Message', 'message', 'msg', 'error'])
  const code = pick(body, ['Code', 'code'])
  return { error: [code, typeof message === 'string' ? message : '未返回 AccessToken'].filter(Boolean).join(': ') }
}

async function postJson(fetchFn, url, body, timeoutMs, extraHeaders = {}) {
  let response
  try {
    response = await fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', ...extraHeaders },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    throw new TraeMultiError('TRANSPORT', `无法连接 ${safeHostOf(url)}（${error?.name === 'TimeoutError' || error?.name === 'AbortError' ? '超时' : '网络错误'}）`, { cause: error })
  }
  const text = await response.text()
  let json
  try { json = JSON.parse(text) } catch { json = undefined }
  return { response, text, json }
}

function safeHostOf(url) {
  try { return new URL(url).origin } catch { return '上游服务' }
}

/** PAT / direct-JWT token source for one account. */
export async function exchangePatToSession({ fetchFn = globalThis.fetch, apiHost, pat, clientId = PAT_CLIENT_ID, timeoutMs = 30_000 }) {
  const secret = String(pat || '').trim()
  if (!secret) throw new TraeMultiError('MISSING_CREDENTIAL', '尚未配置 PAT（个人访问令牌）')

  // Allow pasting an existing Cloud-IDE JWT directly: no refresh capability, validate expiry.
  if (isJwt(secret)) {
    const session = sessionFromToken(secret, undefined, { source: 'jwt' })
    if (session.expiresAt <= Date.now() + 5000) {
      throw new TraeMultiError('AUTH', '填入的 JWT 已过期且无法自动续期，请改用 PAT（个人访问令牌）或「一键授权登录」')
    }
    return session
  }

  const base = String(apiHost || 'https://api.enterprise.trae.cn').replace(/\/+$/, '')
  if (!isTrustedTraeOrigin(base)) {
    throw new TraeMultiError('UNTRUSTED_HOST', 'PAT 兑换地址不是受信任的 TRAE 官方 HTTPS 域名，已拒绝发送凭据')
  }
  const { response, text, json } = await postJson(fetchFn, `${base}${EXCHANGE_PATH}`, {
    RefreshToken: secret,
    ClientID: clientId,
    ClientId: clientId,
  }, timeoutMs)

  const found = unwrapExchangeBody(json)
  if (!response.ok || !found.token) {
    const detail = redactText(found.error || text || `HTTP ${response.status}`, [secret])
    const auth = response.status === 401 || response.status === 403 || /token|auth|expire|invalid|unauthor|令牌|无效/i.test(detail)
    throw new TraeMultiError(
      auth ? 'AUTH' : response.status >= 500 ? 'SERVER' : 'AUTH_EXCHANGE_FAILED',
      `PAT 兑换模型令牌失败（HTTP ${response.status}）${detail ? `：${detail}` : ''}`,
      { status: response.status >= 100 && response.status <= 599 ? response.status : undefined },
    )
  }
  return sessionFromToken(found.token, found.expiry, { source: 'pat' })
}

/**
 * Refresh an OAuth grant payload under a DSH credential record lock.
 * Returns `{ nextPayload, session }`.
 */
export async function refreshOAuthPayload({ fetchFn = globalThis.fetch, payload, timeoutMs = 30_000, force = false }) {
  const now = Date.now()
  const token = payload.token || payload.accessToken
  const expiresAt = parseTimestampMs(payload.expiresAt) ?? (token ? jwtExpiryMs(token) : undefined)
  const freshEnough = token && expiresAt !== undefined && expiresAt - REFRESH_SKEW_MS > now
  // Unknown expiry: if we already hold a token and caller is not forcing, do not loop refreshing every call;
  // callers force refresh on 401.
  const usableWithoutExpiry = token && expiresAt === undefined && !force
  if ((freshEnough || usableWithoutExpiry) && !force) {
    return {
      nextPayload: payload,
      session: sessionFromToken(token, expiresAt, { source: 'oauth' }),
      refreshed: false,
    }
  }

  const refreshToken = payload.refreshToken
  if (!refreshToken) {
    if (token && (!expiresAt || expiresAt > now)) {
      return { nextPayload: payload, session: sessionFromToken(token, expiresAt, { source: 'oauth' }), refreshed: false }
    }
    throw new TraeMultiError('AUTH', 'OAuth 登录缺少 refreshToken，请重新进行「一键浏览器授权登录」')
  }
  const userId = payload.userId !== undefined && payload.userId !== null ? String(payload.userId) : ''
  if (!userId) throw new TraeMultiError('AUTH', 'OAuth 登录信息缺少 UserID，请重新进行「一键浏览器授权登录」')

  // CRITICAL: use the account's own host from the OAuth callback (enterprise =
  // console.enterprise.trae.cn). Falling back to loginHost, never blindly api.trae.cn for enterprise.
  const host = String(payload.host || payload.consoleHost || (payload.edition === 'personal' ? 'https://api.trae.cn' : 'https://console.enterprise.trae.cn')).replace(/\/+$/, '')
  if (!isTrustedTraeOrigin(host)) {
    throw new TraeMultiError('UNTRUSTED_HOST', 'OAuth 令牌刷新地址不是受信任的 TRAE 官方 HTTPS 域名，已拒绝发送 refreshToken，请重新授权登录')
  }
  const { response, text, json } = await postJson(fetchFn, `${host}${EXCHANGE_PATH}`, {
    ClientID: payload.clientId || OAUTH_CLIENT_ID,
    RefreshToken: refreshToken,
    ClientSecret: '-',
    UserID: String(userId),
  }, timeoutMs)

  const found = unwrapExchangeBody(json)
  if (!response.ok || !found.token) {
    const detail = redactText(found.error || text || `HTTP ${response.status}`, [refreshToken])
    const auth = response.status === 401 || response.status === 403 || /20101|invalid|refresh|expired|unauthor|无效/i.test(detail)
    throw new TraeMultiError(
      auth ? 'AUTH' : response.status >= 500 ? 'SERVER' : 'TOKEN_REFRESH_FAILED',
      `OAuth 令牌刷新失败（HTTP ${response.status}）${detail ? `：${detail}` : ''}${auth ? '，请重新授权登录' : ''}`,
      { status: response.status >= 100 && response.status <= 599 ? response.status : undefined },
    )
  }
  const newExpiry = parseTimestampMs(found.expiry) ?? jwtExpiryMs(found.token) ?? (now + 14 * 24 * 3600 * 1000)
  const nextPayload = {
    ...payload,
    token: found.token,
    // Refresh token rotation: persist the new refresh token when returned; keep old only if upstream omits it.
    refreshToken: found.refreshToken || refreshToken,
    expiresAt: newExpiry,
    ...(found.refreshExpiry ? { refreshExpiresAt: parseTimestampMs(found.refreshExpiry) } : {}),
    updatedAt: now,
  }
  return { nextPayload, session: sessionFromToken(nextPayload.token, nextPayload.expiresAt, { source: 'oauth' }), refreshed: true }
}

/**
 * Per-account model token manager. Owns its own memory cache and pending lock.
 */
export class AccountTokenManager {
  constructor(options) {
    this.account = options.account
    this.credentialStore = options.credentialStore
    this.fetch = options.fetch || globalThis.fetch
    this.timeoutMs = options.timeoutMs || 30_000
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    this.session = undefined
    this.sessionKey = undefined
    this.pending = undefined
    this.userInfo = undefined // cached { token, info: { userId, username, email, tenantId } } per account
    this.userInfoPending = undefined // { token, promise }
    this.generation = 0
  }

  setAccount(account) {
    const identityChanged = this.account?.id !== account.id
      || this.account?.patRef !== account.patRef
      || this.account?.apiHost !== account.apiHost
      || this.account?.edition !== account.edition
    this.account = account
    if (identityChanged) this.reset()
  }

  reset() {
    this.generation++
    this.session = undefined
    this.sessionKey = undefined
    this.patFingerprint = undefined
    this.pending = undefined
    this.userInfo = undefined
    this.userInfoPending = undefined
  }

  credentialKey() {
    if (this.session?.token) return this.session.token
    if (this.patFingerprint) return this.patFingerprint
    return this.sessionKey
  }

  /**
   * Resolve effective model credential mode + credential fingerprint (non-reversible hash
   * is avoided to keep deps minimal; we compare raw strings only in memory).
   */
  async resolveCredentialMode() {
    const store = this.credentialStore
    const [patHit, oauthRec] = await Promise.all([
      store.readPat(this.account),
      store.readOAuthRecord(this.account.id),
    ])
    const oauthPayload = oauthRec?.payload
    const hasOAuth = Boolean(oauthPayload && (oauthPayload.token || oauthPayload.refreshToken))
    if (patHit && hasOAuth) {
      const pref = oauthPayload.preferredLogin
      return { mode: pref === 'oauth' ? 'oauth' : 'pat', pat: patHit.value, oauthPayload, oauthRecord: oauthRec }
    }
    if (hasOAuth) return { mode: 'oauth', pat: undefined, oauthPayload, oauthRecord: oauthRec }
    if (patHit) return { mode: 'pat', pat: patHit.value, oauthPayload: undefined, oauthRecord: undefined }
    return { mode: 'none', pat: undefined, oauthPayload: undefined, oauthRecord: undefined }
  }

  async get(force = false) {
    const cred = await this.resolveCredentialMode()
    if (cred.mode === 'none') {
      this.session = undefined
      this.sessionKey = undefined
      throw new TraeMultiError(
        'MISSING_CREDENTIAL',
        this.account.edition === 'enterprise'
          ? '该账号尚未登录模型：请填写 PAT 并验证，或点击「一键浏览器授权登录」（控制台邮箱密码只能查余额，不能调模型）'
          : '该账号尚未登录模型：请填写 PAT 或点击「一键浏览器授权登录」',
      )
    }

    if (cred.mode === 'pat') {
      // Fingerprint (not raw secret) identifies which PAT produced the cached JWT/userInfo.
      const patFingerprint = `fp:${crypto.createHash('sha256').update(cred.pat).digest('hex').slice(0, 16)}`
      if (this.patFingerprint !== patFingerprint) {
        this.session = undefined
        this.sessionKey = undefined
        this.userInfo = undefined
        this.patFingerprint = patFingerprint
      }
      if (this.session && (this.session.expiresAt - REFRESH_SKEW_MS > this.now()) && !force) {
        return this.session
      }
    }

    if (cred.mode === 'oauth' && !force && this.pending === undefined) {
      // OAuth fast path: a cached JWT that is still fresh (beyond the refresh
      // skew) is returned WITHOUT entering the cross-process modifyRecord lock.
      // Every stream() call goes through get(); without this gate each message
      // would serialise on the credential record lock even when nothing needs
      // refreshing. The lock path below remains the only writer.
      const cachedToken = cred.oauthPayload?.token
      const cachedExpiry = cachedToken
        ? (parseTimestampMs(cred.oauthPayload.expiresAt) ?? jwtExpiryMs(cachedToken))
        : undefined
      const cachedFresh = cachedToken && cachedExpiry !== undefined && cachedExpiry - REFRESH_SKEW_MS > this.now()
      if (cachedFresh && this.session?.token === cachedToken) {
        return this.session
      }
    }

    if (!force && this.pending) return this.pending
    const generation = this.generation
    const accountId = this.account.id
    const pending = (async () => {
      if (cred.mode === 'pat') {
        const session = await exchangePatToSession({
          fetchFn: this.fetch,
          apiHost: this.account.apiHost || (this.account.edition === 'enterprise' ? 'https://api.enterprise.trae.cn' : 'https://api.trae.cn'),
          pat: cred.pat,
          timeoutMs: this.timeoutMs,
        })
        if (generation === this.generation) {
          this.session = session
          this.sessionKey = `pat:${cred.pat}`
        }
        return session
      }
      // OAuth: refresh inside modifyRecord lock for atomic rotation persistence.
      // Capture what WE observed before entering the cross-process lock.
      const observedToken = cred.oauthPayload?.token
      const { payload } = await this.credentialStore.modifyOAuthRecord(accountId, async current => {
        const base = current && (current.token || current.refreshToken) ? current : cred.oauthPayload
        if (!base) throw new TraeMultiError('MISSING_CREDENTIAL', 'OAuth 登录态已被清除，请重新授权登录')
        // Another writer already rotated the token while we waited for the lock.
        // Reuse its freshly rotated token instead of refreshing again with an
        // already-invalidated refresh token (which upstream rejects with 20101).
        const currentExpires = parseTimestampMs(base.expiresAt) ?? (base.token ? jwtExpiryMs(base.token) : undefined)
        const rotatedByPeer = force && observedToken && base.token && base.token !== observedToken
          && currentExpires !== undefined && currentExpires - 60_000 > this.now()
        if (rotatedByPeer) {
          return { payload: undefined, result: { nextPayload: base, session: sessionFromToken(base.token, currentExpires, { source: 'oauth' }), refreshed: false } }
        }
        const refreshed = await refreshOAuthPayload({
          fetchFn: this.fetch,
          payload: base,
          timeoutMs: this.timeoutMs,
          force,
        })
        if (!refreshed.refreshed) {
          return { payload: undefined, result: refreshed }
        }
        return { payload: refreshed.nextPayload, result: refreshed }
      })
      const finalPayload = payload || cred.oauthPayload
      const finalToken = finalPayload.token
      const expiresAt = parseTimestampMs(finalPayload.expiresAt) ?? jwtExpiryMs(finalToken)
      const session = sessionFromToken(finalToken, expiresAt, { source: 'oauth' })
      if (generation === this.generation) {
        this.session = session
        this.sessionKey = `oauth:${accountId}`
      }
      return session
    })()

    this.pending = pending
    const clear = () => { if (this.pending === pending) this.pending = undefined }
    pending.then(clear, clear)
    return pending
  }

  /**
   * Fetch account identity (UserID, username, email) for the current model JWT.
   * Works for BOTH PAT and OAuth model logins.
   * Cached per JWT (never across accounts), coalesces concurrent requests.
   * Returns `{ userId, username?, email?, tenantId? }` or `undefined` on non-fatal failure.
   */
  async getUserInfo(force = false) {
    let session
    try {
      session = await this.get(false)
    } catch {
      return undefined
    }
    if (!session?.token) return undefined
    const credKey = this.credentialKey()
    if (!force && this.userInfo && this.userInfo.credKey === credKey) return this.userInfo.info
    if (this.userInfoPending && this.userInfoPending.credKey === credKey) return this.userInfoPending.promise

    const token = session.token
    const promise = (async () => {
      // Try enterprise API host first, then login/auth host if needed (enterprise console gateway also serves GetUserInfo).
      const hosts = [...new Set([
        this.account.apiHost || 'https://api.enterprise.trae.cn',
        this.account.edition === 'enterprise' ? 'https://console.enterprise.trae.cn' : undefined,
        'https://api.trae.cn',
      ].filter(h => h && isTrustedTraeOrigin(h)))]
      for (const host of hosts) {
        try {
          const res = await this.fetch(`${host.replace(/\/+$/, '')}${USER_INFO_PATH}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              accept: 'application/json',
              'x-cloudide-token': token,
              authorization: `Cloud-IDE-JWT ${token}`,
            },
            body: '{}',
            redirect: 'manual',
            signal: AbortSignal.timeout(12_000),
          })
          if (!res.ok) continue
          const body = await res.json()
          const code = body?.code ?? body?.Code
          if (code !== undefined && Number(code) !== 0) continue
          const data = body?.Data || body?.data || body?.Result || body
          const info = data?.UserInfo || data?.userInfo || data?.user_info || data
          if (!info || typeof info !== 'object') continue
          const id = info.UserID ?? info.UserId ?? info.userId ?? info.user_id
          const name = info.Username ?? info.UserName ?? info.username ?? info.Name ?? info.name ?? info.NickName ?? info.ScreenName
          const email = info.Email ?? info.email
          const tenant = info.TenantID ?? info.TenantId ?? info.tenant_id ?? info.TenantName ?? info.tenantName
          if (id === undefined && !name && !email) continue
          const result = {
            ...(id !== undefined && id !== null ? { userId: String(id) } : {}),
            ...(typeof name === 'string' && name.trim() ? { username: name.trim().slice(0, 80) } : {}),
            ...(typeof email === 'string' && email.trim() ? { email: email.trim().slice(0, 120) } : {}),
            ...(tenant !== undefined && tenant !== null && typeof tenant !== 'object' ? { tenantLabel: String(tenant).slice(0, 80) } : {}),
          }
          // Also merge JWT claim fallback fields when present
          const claims = decodeJwtPayload(token) || {}
          const cd = isObject(claims.data) ? claims.data : {}
          if (!result.userId) {
            const cid = cd.user_id ?? cd.userId ?? claims.sub
            if (cid !== undefined) result.userId = String(cid)
          }
          if (!result.username) {
            const cname = pick(cd, ['username', 'user_name', 'name', 'Nickname', 'nickname'])
            if (typeof cname === 'string' && cname.trim()) result.username = cname.trim().slice(0, 80)
          }
          if (!result.email) {
            const cemail = typeof cd.email === 'string' ? cd.email : (typeof claims.email === 'string' ? claims.email : undefined)
            if (cemail) result.email = cemail.slice(0, 120)
          }
          return result
        } catch {
          // Try next host
        }
      }
      // Fallback: decode JWT claims locally if network GetUserInfo unavailable
      const claims = decodeJwtPayload(token) || {}
      const cd = isObject(claims.data) ? claims.data : {}
      const cid = cd.user_id ?? cd.userId ?? claims.sub
      const cname = pick(cd, ['username', 'user_name', 'name', 'Nickname', 'nickname'])
      const cemail = typeof cd.email === 'string' ? cd.email : undefined
      if (cid || cname || cemail) {
        return {
          ...(cid !== undefined ? { userId: String(cid) } : {}),
          ...(cname ? { username: String(cname).slice(0, 80) } : {}),
          ...(cemail ? { email: cemail.slice(0, 120) } : {}),
        }
      }
      return undefined
    })()

    this.userInfoPending = { token, credKey, promise }
    try {
      const info = await promise
      if (info && this.credentialKey() === credKey) this.userInfo = { token, credKey, info }
      return info
    } finally {
      if (this.userInfoPending?.promise === promise) this.userInfoPending = undefined
    }
  }

  /** Status info (no raw token) for UI display. */
  getStatus() {
    return this.session ? {
      hasCachedToken: true,
      expiresAt: this.session.expiresAt,
      expiryKnown: this.session.expiryKnown,
      source: this.session.source,
      name: this.session.name,
    } : { hasCachedToken: false }
  }
}
