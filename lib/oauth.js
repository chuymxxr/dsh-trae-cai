/**
 * One-click browser OAuth (PKCE S256) login for TRAE accounts.
 *
 * OAuth PKCE flow (callback parameter layout per trae-cn-provider MIT):
 *  - Bind temporary HTTP server on `127.0.0.1:0` handling a per-flow unguessable
 *    callback path `/authorize/<random>` so third-party web pages cannot forge a callback.
 *  - Open `<loginHost>/authorization?...` where:
 *      enterprise -> https://console.enterprise.trae.cn
 *      personal   -> https://www.trae.cn
 *  - Real callback query carries `userJwt` (URL-encoded JSON {Token, RefreshToken,
 *    TokenExpireAt, RefreshExpireAt}) and `userInfo` (URL-encoded JSON
 *    {UserInfo:{UserID, Name, Account, Email, ...}}) plus `host` (tenant gateway
 *    / refresh host — MUST be used for token refresh to avoid error 20101).
 *  - Fallback `authCodeInfo` (or `code` query) exchanges via
 *    POST https://api.trae.cn/trae/api/v3/oauth/ExchangeToken with PKCE verifier.
 *  - Secrets are written directly on the Host into `ctx.credentials` records;
 *    tokens NEVER transit the browser page. Callback query strings are NEVER logged raw.
 */

import http from 'node:http'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { TraeMultiError, redactText } from './errors.js'
import { parseTimestampMs, jwtExpiryMs } from './credentials.js'
import { OAUTH_CLIENT_ID, USER_INFO_PATH } from './token-auth.js'
import { isTrustedTraeOrigin } from './accounts.js'
import { safeHostname } from './util.js'

const PKCE_EXCHANGE_PATH = '/trae/api/v3/oauth/ExchangeToken'
const DEFAULT_IDE_VERSION = '3.4.1'
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000

const CODE_KEYS = ['AuthCode', 'authCode', 'auth_code', 'code']

function safeJsonParse(text) {
  if (typeof text !== 'string' || !text) return undefined
  try { return JSON.parse(text) } catch { return undefined }
}

function digForCode(node, depth = 0) {
  if (depth > 5) return ''
  if (typeof node === 'string') {
    for (const key of CODE_KEYS) {
      const m = node.match(new RegExp(`"${key}"\\s*:\\s*"([^"]+)"`))
      if (m) return m[1]
    }
    return ''
  }
  if (node && typeof node === 'object') {
    for (const key of CODE_KEYS) {
      if (typeof node[key] === 'string' && node[key]) return node[key]
    }
    for (const v of Object.values(node)) {
      const hit = digForCode(v, depth + 1)
      if (hit) return hit
    }
  }
  return ''
}

/** Parse OAuth callback query string into structured credentials (never logs values). */
export function parseOAuthCallback(search) {
  const raw = String(search || '').replace(/^\?/, '')
  const params = new URLSearchParams(raw)
  const getJson = key => {
    const val = params.get(key)
    return safeJsonParse(val)
  }

  // Real observed shape: userJwt + userInfo + host
  const jwtObj = getJson('userJwt')
  const directToken = (jwtObj && typeof jwtObj === 'object' && (jwtObj.Token || jwtObj.token || jwtObj.AccessToken))
    || params.get('token')
  if (directToken) {
    const infoWrap = getJson('userInfo') || {}
    const info = infoWrap.UserInfo && typeof infoWrap.UserInfo === 'object' ? infoWrap.UserInfo : infoWrap
    const hostParam = params.get('host') || params.get('consoleHost') || params.get('coreHost') || ''
    let cleanHost = ''
    if (hostParam) {
      try {
        const origin = new URL(hostParam).origin
        // Only accept official TRAE HTTPS origins; untrusted callback hosts are ignored.
        if (isTrustedTraeOrigin(origin)) cleanHost = origin
      } catch { cleanHost = '' }
    }
    const userId = info.UserID ?? info.userId ?? info.user_id
    return {
      kind: 'credentials',
      payload: {
        token: String(directToken),
        refreshToken: String(jwtObj?.RefreshToken || params.get('refreshToken') || ''),
        expiresAt: parseTimestampMs(jwtObj?.TokenExpireAt) ?? jwtExpiryMs(String(directToken)) ?? (Date.now() + 14 * 86400_000),
        ...(jwtObj?.RefreshExpireAt || params.get('refreshExpireAt') ? { refreshExpiresAt: parseTimestampMs(jwtObj?.RefreshExpireAt ?? params.get('refreshExpireAt')) } : {}),
        userId: userId !== undefined && userId !== null ? String(userId) : '',
        username: String(info.Name || info.name || info.Account || params.get('username') || '').replace(/[\u0000-\u001f<>]/g, '').slice(0, 60),
        ...(info.Email ? { email: String(info.Email).slice(0, 120) } : {}),
        ...(cleanHost ? { host: cleanHost } : {}),
        clientId: OAUTH_CLIENT_ID,
        updatedAt: Date.now(),
      },
    }
  }

  // Fallback 1: authCodeInfo (URL-encoded JSON) or direct code/auth_code query
  for (const key of ['code', 'authCode', 'auth_code']) {
    const direct = params.get(key)
    if (direct) return { kind: 'authCode', code: direct }
  }
  const authCodeInfo = params.get('authCodeInfo')
  if (authCodeInfo) {
    const parsed = safeJsonParse(authCodeInfo)
    const code = (parsed ? digForCode(parsed) : '') || digForCode(authCodeInfo)
    if (code) return { kind: 'authCode', code }
  }

  // Error returned in query
  const errDesc = params.get('error_description') || params.get('error')
  return { kind: 'unknown', error: errDesc ? redactText(errDesc) : '' }
}

function buildDeviceInfo() {
  const shortHost = safeHostname('TRAE-DEVICE')
  return {
    DeviceID: crypto.randomUUID(),
    MachineID: crypto.createHash('sha512').update(crypto.randomUUID()).digest('hex'),
    PlatformCode: 'IDE_PC',
    DeviceType: 'PC',
    DeviceName: shortHost, // real short hostname — avoids 2-model trial catalog fallback
    ClientVersion: DEFAULT_IDE_VERSION,
  }
}

/**
 * Open a URL in the system default browser without shell interpolation.
 * Never spawns `process.execPath` (in Electron Desktop that is the GUI binary!).
 */
export function openSystemBrowser(url) {
  try {
    const u = new URL(url)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false
  } catch { return false }

  try {
    if (process.platform === 'win32') {
      // `explorer.exe <url>` delegates to the default browser handler.
      const child = spawn('explorer.exe', [url], { stdio: 'ignore', detached: true, windowsHide: true })
      child.on('error', () => {})
      child.unref()
      return true
    }
    const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open'
    const child = spawn(cmd, [url], { stdio: 'ignore', detached: true })
    child.on('error', () => {})
    child.unref()
    return true
  } catch {
    return false
  }
}

/** HTML page shown in the browser tab after callback lands. */
function resultPage(ok, message) {
  const safeMsg = String(message).replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]))
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>${ok ? 'TRAE 授权成功' : 'TRAE 授权未完成'}</title>
<style>body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#f7f8fa;color:#1f2329;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}.card{background:#fff;border:1px solid #e5e6eb;border-radius:14px;padding:32px 36px;max-width:440px;box-shadow:0 8px 30px rgba(0,0,0,.06)}h1{font-size:20px;margin:0 0 12px}p{font-size:14px;line-height:1.7;color:#4e5969;margin:0}</style>
</head><body><div class="card"><h1>${ok ? '✅ 授权成功' : '⚠️ 授权未完成'}</h1><p>${safeMsg}</p></div></body></html>`
}

/**
 * Manage pending OAuth logins keyed by accountId (one active flow per account).
 */
export class OAuthLoginManager {
  constructor(options = {}) {
    this.credentialStore = options.credentialStore
    this.fetchFn = options.fetch || globalThis.fetch
    this.openBrowser = options.openBrowser || openSystemBrowser
    this.logger = options.logger || console
    this.timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS
    this.sessions = new Map() // accountId -> session state
  }

  getStatus(accountId) {
    const s = this.sessions.get(accountId)
    if (!s) return { status: 'idle' }
    return {
      status: s.status, // 'pending' | 'success' | 'error' | 'cancelled'
      startedAt: s.startedAt,
      finishedAt: s.finishedAt,
      authorizeUrl: s.status === 'pending' ? s.authorizeUrl : undefined,
      error: s.error,
      userLabel: s.userLabel,
    }
  }

  cancel(accountId) {
    const s = this.sessions.get(accountId)
    if (s && s.status === 'pending') {
      s.cancel?.()
      s.status = 'cancelled'
      s.finishedAt = Date.now()
      s.error = undefined
    }
  }

  /**
   * Start an OAuth flow for an account. Resolves immediately once the loopback
   * listener is bound and returns `{ authorizeUrl }`; the browser callback
   * completes asynchronously and persists tokens into `ctx.credentials`.
   */
  async start({ account, onSuccess, forceBrowser = true }) {
    // Cancel any previous pending attempt for this account.
    this.cancel(account.id)

    const loginHost = String(account.loginHost || (account.edition === 'personal' ? 'https://www.trae.cn' : 'https://console.enterprise.trae.cn')).replace(/\/+$/, '')
    if (!isTrustedTraeOrigin(loginHost)) {
      throw new TraeMultiError('UNTRUSTED_HOST', '授权登录地址必须是受信任的 TRAE 官方 HTTPS 域名')
    }
    const deviceInfo = buildDeviceInfo()
    const verifier = crypto.randomBytes(48).toString('base64url')
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url')
    const callbackToken = crypto.randomBytes(24).toString('base64url')
    const callbackPath = `/authorize/${callbackToken}`
    const clientId = OAUTH_CLIENT_ID
    const ideVersion = DEFAULT_IDE_VERSION

    const state = {
      accountId: account.id,
      status: 'pending',
      startedAt: Date.now(),
      authorizeUrl: '',
      verifier,
      deviceInfo,
      server: undefined,
      timer: undefined,
      done: undefined,
      cancel: undefined,
    }

    const completion = new Promise((resolve, reject) => {
      state.done = { resolve, reject }
    })
    // Avoid unhandled rejection if nobody awaits `completion`.
    completion.catch(() => {})

    let settled = false
    const cleanupServer = () => {
      if (state.timer) { clearTimeout(state.timer); state.timer = undefined }
      try { state.server?.close() } catch { /* ignore */ }
      try { state.server?.closeAllConnections?.() } catch { /* ignore */ }
    }

    state.cancel = () => {
      cleanupServer()
      state.done?.reject(new TraeMultiError('OAUTH_CANCELLED', '已取消浏览器授权登录'))
    }

    const server = http.createServer((req, res) => {
      const respond = (status, ok, msg) => {
        if (res.writableEnded) return
        res.writeHead(status, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
          'x-content-type-options': 'nosniff',
        })
        res.end(resultPage(ok, msg))
      }
      try {
        const reqUrl = new URL(req.url || '/', `http://127.0.0.1`)
        if (req.method !== 'GET' || reqUrl.pathname !== callbackPath) {
          respond(404, false, '无效的回调路径。')
          return
        }
        const parsed = parseOAuthCallback(reqUrl.search)
        if (parsed.kind === 'unknown') {
          // Do NOT finish the session on a malformed callback so the user can retry in the browser.
          this.logger.warn(`dsh-trae-cai: OAuth callback on ${account.id} missing recognized credentials`)
          respond(400, false, `未识别到登录凭据${parsed.error ? `：${parsed.error}` : '，请回到授权页重新点击登录授权'}`)
          return
        }

        if (settled) {
          respond(200, true, '授权已经处理完成，可以关闭此页面返回 DSH。')
          return
        }

        ;(async () => {
          try {
            let payload
            if (parsed.kind === 'credentials') {
              payload = {
                ...parsed.payload,
                clientId,
                preferredLogin: 'oauth',
                edition: account.edition,
                // Refresh host must be an official TRAE HTTPS origin.
                host: parsed.payload.host || (isTrustedTraeOrigin(loginHost) ? loginHost : (account.edition === 'enterprise' ? 'https://console.enterprise.trae.cn' : 'https://api.trae.cn')),
              }
            } else {
              // authCode fallback: POST /trae/api/v3/oauth/ExchangeToken on api.trae.cn with PKCE
              const exchangeHost = account.edition === 'enterprise' ? 'https://api.enterprise.trae.cn' : 'https://api.trae.cn'
              if (!isTrustedTraeOrigin(exchangeHost)) throw new TraeMultiError('UNTRUSTED_HOST', '授权码兑换地址不受信任')
              const exchangeResp = await this.fetchFn(`${exchangeHost}${PKCE_EXCHANGE_PATH}`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', accept: 'application/json' },
                body: JSON.stringify({
                  ClientID: clientId,
                  AuthCode: parsed.code,
                  CodeVerifier: verifier,
                  DeviceInfo: deviceInfo,
                  IDEVersion: ideVersion,
                }),
                signal: AbortSignal.timeout(30_000),
              })
              const json = await exchangeResp.json().catch(() => undefined)
              const tokenBody = json?.Result || json?.Data || json?.data || json
              const token = tokenBody?.Token || tokenBody?.token || tokenBody?.AccessToken
              if (!exchangeResp.ok || !token) throw new TraeMultiError('OAUTH_EXCHANGE_FAILED', `授权码换令牌失败（HTTP ${exchangeResp.status}）`)

              // Fetch user info to obtain string UserID + name
              let userId = ''
              let username = ''
              let email
              try {
                const uiResp = await this.fetchFn(`${exchangeHost}${USER_INFO_PATH}`, {
                  method: 'POST',
                  headers: {
                    'content-type': 'application/json',
                    accept: 'application/json',
                    'x-cloudide-token': token,
                    authorization: `Cloud-IDE-JWT ${token}`,
                  },
                  body: JSON.stringify({ ReqSource: 'IDE', IDEVersion: ideVersion }),
                  signal: AbortSignal.timeout(20_000),
                })
                const uiJson = await uiResp.json().catch(() => undefined)
                const ui = uiJson?.Result || uiJson?.Data || uiJson || {}
                userId = ui.UserID ? String(ui.UserID) : ''
                username = ui.Username || ui.Name || ''
                email = ui.Email
              } catch { /* non-fatal if token itself works; refresh may not work without UserID */ }

              payload = {
                token: String(token),
                refreshToken: String(tokenBody?.RefreshToken || tokenBody?.refreshToken || ''),
                expiresAt: parseTimestampMs(tokenBody?.TokenExpireAt) ?? jwtExpiryMs(String(token)) ?? (Date.now() + 14 * 86400_000),
                userId,
                username: String(username || ''),
                ...(email ? { email: String(email) } : {}),
                host: exchangeHost,
                clientId,
                preferredLogin: 'oauth',
                edition: account.edition,
                updatedAt: Date.now(),
              }
            }

            if (!payload.userId) throw new TraeMultiError('OAUTH_NO_USER', '授权回调缺少 UserID，无法安全刷新令牌，请重试授权')

            // Persist atomically to DSH credentials BEFORE responding success to browser.
            await this.credentialStore.writeOAuthRecord(account.id, payload)

            if (settled) return
            settled = true
            state.status = 'success'
            state.finishedAt = Date.now()
            state.userLabel = payload.username || (payload.email ? payload.email.split('@')[0] : '已授权账号')
            respond(200, true, `账号「${state.userLabel}」的模型登录态已安全保存到 DSH 凭据库。请关闭此页面，回到 DSH 查看已勾选的模型。`)
            cleanupServer()
            state.done?.resolve(payload)
            try { onSuccess?.(payload) } catch { /* listener safety */ }
          } catch (error) {
            if (settled) return
            const msg = error instanceof TraeMultiError ? error.message : '保存登录凭据失败，请重试'
            respond(500, false, msg)
            // Keep flow open for retry unless fatal config issue
          }
        })()
      } catch (error) {
        respond(500, false, '处理授权回调时发生异常，请重试。')
      }
    })

    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    state.server = server
    const port = server.address().port
    const callbackUrl = `http://127.0.0.1:${port}${callbackPath}`

    const params = new URLSearchParams({
      login_version: '1',
      auth_from: 'trae',
      login_channel: 'native_ide',
      plugin_version: ideVersion,
      auth_type: 'local',
      client_id: clientId,
      redirect: '0',
      login_trace_id: crypto.randomUUID(),
      auth_callback_url: callbackUrl,
      machine_id: deviceInfo.MachineID,
      device_id: deviceInfo.DeviceID,
      x_app_version: ideVersion,
      x_app_type: 'stable',
      x_device_type: 'PC',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    })
    params.set('x_device_id', deviceInfo.DeviceID)
    params.set('x_machine_id', deviceInfo.MachineID)

    const authorizeUrl = `${loginHost}/authorization?${params.toString()}`
    state.authorizeUrl = authorizeUrl
    this.sessions.set(account.id, state)

    state.timer = setTimeout(() => {
      if (settled) return
      settled = true
      state.status = 'error'
      state.finishedAt = Date.now()
      state.error = '浏览器授权超时（5 分钟未完成），请重新点击「一键浏览器授权登录」'
      cleanupServer()
      state.done?.reject(new TraeMultiError('OAUTH_TIMEOUT', state.error))
    }, this.timeoutMs)
    if (typeof state.timer.unref === 'function') state.timer.unref()

    let opened = false
    if (forceBrowser) opened = this.openBrowser(authorizeUrl)

    return { authorizeUrl, opened, expiresInMs: this.timeoutMs, status: 'pending' }
  }
}
