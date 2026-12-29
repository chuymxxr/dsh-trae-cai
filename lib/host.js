/**
 * Host orchestrator for dsh-trae-cai.
 *
 * Owns:
 *  - SettingsStore (non-secret config, persisted in plugin's own JSON file,
 *    NEVER touching profile cordis.patch.yml).
 *  - CredentialStore (DSH `ctx.credentials`).
 *  - Per-account AccountTokenManager, ConsoleSessionEngine, quota cache,
 *    OAuthLoginManager and dynamic `ctx.llm.registerAdapter` handles.
 *  - Authenticated HTTP endpoints under `/api/dsh-trae-multi/*` for the
 *    settings page and composer readout.
 *
 * Invariants:
 *  - No secret value (PAT, password, JWT, refresh token, cookie) ever leaves
 *    this module in an HTTP response, log line or error message.
 *  - Account routes are `trae-multi-<key>`, isolated per account.
 *  - Disabling/deleting an account disposes its route immediately; changing
 *    `enabledModelIds` emits `llm/models-updated` for that route only.
 */

import {
  normalizeUiPreferences, providerRouteForKey, providerDisplayName, editionDefaults,
  resolveRouteOwner, makeAccountDraft, PROVIDER_PREFIX,
} from './accounts.js'
import { CredentialStore, makeRecordKey } from './credentials.js'
import { SettingsStore } from './settings-store.js'
import { AccountTokenManager } from './token-auth.js'
import { decodeJwtPayload } from './credentials.js'
import { PATH_QUOTA } from './console-quota.js'
import {
  ConsoleSessionEngine, fetchPersonalPacks, buildAccountQuotaView,
} from './console-quota.js'
import { fetchAccountCatalog } from './trae/catalog.js'
import { AccountTraeAdapter } from './trae/adapter.js'
import { OAuthLoginManager } from './oauth.js'
import { TraeMultiError, redactText, publicError, maskEmail } from './errors.js'
import { isObject as isObj, safeHostname } from './util.js'

export const STATE_ROUTE = '/api/dsh-trae-multi/state'
export const ACTION_ROUTE = '/api/dsh-trae-multi/action'
export const SESSION_QUOTA_ROUTE = '/api/dsh-trae-multi/session-quota'

const QUOTA_STALE_MS = 5 * 60_000

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
}

/**
 * Same-origin gate for the plugin's HTTP endpoints.
 *
 * The DSH web GUI serves these routes from its own origin; any cross-origin
 * browser page is refused BEFORE the handler touches accounts or credentials.
 * Non-browser callers (no Origin header) and the GUI's own origin pass through.
 */
function sameOriginRequest(request) {
  const origin = request.headers.get('origin')
  if (!origin) return true // non-browser client (curl, tests, DSH internal)
  try {
    const originUrl = new URL(origin)
    if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return false
    const forwardedHost = request.headers.get('x-forwarded-host')
    const target = (forwardedHost ? forwardedHost.split(',')[0].trim() : request.headers.get('host')) || ''
    if (!target) return false
    if (originUrl.host.toLowerCase() !== target.toLowerCase()) return false
    // Behind a TLS proxy the forwarded scheme must agree with the declared origin.
    const forwardedProto = request.headers.get('x-forwarded-proto')
    if (forwardedProto) {
      const requestProto = forwardedProto.split(',')[0].trim().toLowerCase()
      if (requestProto !== originUrl.protocol.replace(':', '').toLowerCase()) return false
    }
    return true
  } catch {
    return false
  }
}

function originGuard(handler) {
  return async request => {
    if (!sameOriginRequest(request)) {
      return Response.json(
        { ok: false, error: { code: 'FORBIDDEN_ORIGIN', message: '跨来源请求已被拒绝' } },
        { status: 403, headers: JSON_HEADERS },
      )
    }
    return handler(request)
  }
}

export function createTraeMultiHost(ctx, rawConfig = {}, options = {}) {
  const logger = ctx.logger ?? console
  // Services are bound via ctx.inject below so cold-start order never crashes apply().
  const credHolder = { current: null }
  const credStoreRef = {
    get current() {
      if (!credHolder.current) throw new TraeMultiError('CREDENTIALS_LOADING', 'DSH 凭据服务尚未就绪，请稍后点重试')
      return credHolder.current
    },
  }
  const settings = new SettingsStore({ filePath: options.settingsFilePath })
  if (safeGet(ctx, 'credentials')) credHolder.current = new CredentialStore(safeGet(ctx, 'credentials'))
  let llmService = safeGet(ctx, 'llm')
  const oauthManager = {
    inner: null,
    ensure() {
      if (!this.inner) {
        const store = credStoreRef.current
        this.inner = new OAuthLoginManager({
          credentialStore: store,
          logger: { warn: msg => logger.warn(redactText(msg)) },
          fetch: options.fetch || globalThis.fetch,
        })
      }
      return this.inner
    },
    getStatus(id) { return this.inner ? this.inner.getStatus(id) : { status: 'idle' } },
    start(args) { return this.ensure().start(args) },
    cancel(id) { this.inner?.cancel(id) },
  }

  const fetchFn = options.fetch || globalThis.fetch
  const hostName = safeHostname('DESKTOP-TRAE')

  // Per-account runtime state, NEVER shared across account ids.
  const tokenManagers = new Map() // accountId -> AccountTokenManager
  const consoleEngines = new Map() // accountId -> ConsoleSessionEngine
  const adapters = new Map() // accountId -> AccountTraeAdapter
  const registrations = new Map() // accountId -> handle (disposer)
  const accountStates = new Map() // accountId -> { creds, quota, quotaError, quotaLoading, userInfo }
  const quotaInFlight = new Map() // accountId -> Promise
  let disposed = false

  function safeGet(context, serviceName) {
    try { return context.get(serviceName) } catch { return undefined }
  }

  function getTokenManager(accountOrId) {
    const account = typeof accountOrId === 'string' ? settings.getAccount(accountOrId) : accountOrId
    if (!account) throw new TraeMultiError('ACCOUNT_NOT_FOUND', '账号不存在')
    // Pass a lazy proxy so constructing/caching token managers NEVER throws
    // while credentials service is still mounting; only actual calls need it.
    const lazyCredStore = new Proxy({}, {
      get(_target, prop) {
        const store = credHolder.current
        if (!store) {
          return async () => { throw new TraeMultiError('CREDENTIALS_LOADING', '凭据服务尚未就绪，请稍后重试') }
        }
        const val = store[prop]
        return typeof val === 'function' ? val.bind(store) : val
      },
    })
    let mgr = tokenManagers.get(account.id)
    if (!mgr) {
      mgr = new AccountTokenManager({
        account,
        credentialStore: lazyCredStore,
        fetch: fetchFn,
      })
      tokenManagers.set(account.id, mgr)
    } else {
      mgr.setAccount(account)
    }
    return mgr
  }

  function getConsoleEngine(accountOrId) {
    const account = typeof accountOrId === 'string' ? settings.getAccount(accountOrId) : accountOrId
    if (!account) throw new TraeMultiError('ACCOUNT_NOT_FOUND', '账号不存在')
    let engine = consoleEngines.get(account.id)
    if (!engine) {
      engine = new ConsoleSessionEngine({
        consoleHost: account.consoleHost,
        fetch: fetchFn,
        readCredentials: async () => {
          const live = settings.getAccount(account.id)
          if (!live || !credHolder.current) return {}
          return credHolder.current.readConsoleCredentials(live)
        },
      })
      consoleEngines.set(account.id, engine)
    } else {
      engine.setHost(account.consoleHost)
    }
    return engine
  }

  function getOrCreateAdapter(account) {
    let adapter = adapters.get(account.id)
    if (!adapter) {
      adapter = new AccountTraeAdapter({
        accountId: account.id,
        getAccount: id => settings.getAccount(id),
        tokenManager: getTokenManager(account),
        fetch: fetchFn,
        deviceName: hostName,
        logger,
        resolveAttachments: () => {
          try { return ctx.get('attachments') } catch { return undefined }
        },
      })
      adapter.onEnsureCatalog = async (accountId, force) => {
        try { await ensureCatalog(accountId, force) } catch { /* handled in listModels caller */ }
      }
      adapters.set(account.id, adapter)
    }
    return adapter
  }

  function providerOf(account) {
    return providerRouteForKey(account.key)
  }

  function isAccountRoutable(account) {
    return Boolean(account && account.enabled)
  }

  /** Reconcile dynamic `llmService` registrations with current settings accounts. */
  function syncRegistrations() {
    if (disposed || !llmService) return
    const desired = new Map()
    for (const account of settings.accounts) {
      if (isAccountRoutable(account)) desired.set(account.id, account)
    }

    // Dispose removed or disabled accounts' routes.
    for (const [id, handle] of [...registrations.entries()]) {
      if (!desired.has(id)) {
        try { handle() } catch { /* already disposed */ }
        registrations.delete(id)
        adapters.delete(id)
      }
    }

    // Register new accounts. Existing handles use `.replace` if route changed.
    for (const [id, account] of desired.entries()) {
      const route = providerOf(account)
      const adapter = getOrCreateAdapter(account)
      // Keep route ownership free of label; providerInfo() reads live label via getAccount(),
      // but DSH caches `name` at register time -> `.replace([route])` re-reads providerInfo.
      getTokenManager(account)
      getConsoleEngine(account)
      if (!accountStates.has(id)) {
        accountStates.set(id, { creds: undefined, quota: undefined, quotaLoading: false })
      }
      const existing = registrations.get(id)
      if (existing) {
        if (existing._route !== route) {
          try { existing.replace([route]); existing._route = route } catch { logger.warn(`dsh-trae-cai: route replace failed for ${route}`) }
        }
      } else {
        try {
          const handle = llmService.registerAdapter([route], adapter)
          handle._route = route
          registrations.set(id, handle)
        } catch (error) {
          logger.warn(`dsh-trae-cai: cannot register route "${route}" (${publicError(error).message})`)
        }
      }
    }

  }

  function notifyRouteModels(accountId) {
    try {
      const account = settings.getAccount(accountId)
      if (!account) return
      if (typeof ctx.emit === 'function') {
        ctx.emit('llm/models-updated', providerOf(account))
      }
    } catch { /* ignore */ }
  }

  /** Re-read providerInfo after an account label change so the model picker shows the new name. */
  function refreshRouteLabel(accountId) {
    const account = settings.getAccount(accountId)
    if (!account) return
    const reg = registrations.get(accountId)
    if (reg && typeof reg.replace === 'function') {
      try { reg.replace([providerOf(account)]) } catch { /* ignore */ }
    }
    notifyRouteModels(accountId)
    try { ctx.emit('llm/adapters-updated') } catch { /* ignore */ }
  }

  /** Refresh credential presence info (safe, never raw secrets) for one account. */
  async function refreshCredsInfo(accountId) {
    const account = settings.getAccount(accountId)
    if (!account) return undefined
    const state = ensureState(accountId)
    state.creds = await credStoreRef.current.describeAccountCredentials(account)
    return state.creds
  }

  /**
   * Fetch account identity (username, masked e-mail, userId) via GetUserInfo for
   * BOTH PAT and OAuth model logins. Cached per model credential so UI shows
   * which TRAE user this PAT belongs to.
   */
  async function refreshAccountIdentity(accountId, force = false) {
    const account = settings.getAccount(accountId)
    if (!account) return undefined
    const state = ensureState(accountId)
    if (!state.creds) await refreshCredsInfo(accountId).catch(() => {})
    if (!state.creds?.model?.loggedIn) {
      state.userInfo = undefined
      return undefined
    }
    if (!force && state.userInfo) return state.userInfo
    if (state.userInfoPending) return state.userInfoPending
    state.userInfoPending = (async () => {
      try {
        const info = await getTokenManager(account).getUserInfo(force)
        if (info) {
          state.userInfo = {
            userId: info.userId,
            username: info.username,
            emailMasked: info.email ? maskEmail(info.email) : undefined,
            tenantLabel: info.tenantLabel,
            fetchedAt: Date.now(),
            source: state.creds.model.source,
          }
          // Default display name follows the upstream account username until user explicitly customizes it.
          const live = settings.getAccount(accountId)
          const nextUsername = String(info.username || '').trim().slice(0, 60)
          if (live && !live.labelCustom && nextUsername && live.label !== nextUsername) {
            await settings.updateAccount(accountId, prev => ({ ...prev, label: nextUsername })).catch(() => {})
            refreshRouteLabel(accountId)
          }
        } else {
          state.userInfo = undefined
        }
      } catch {
        // Non-fatal: never break quota display because identity lookup failed
      } finally {
        state.userInfoPending = undefined
      }
      return state.userInfo
    })()
    return state.userInfoPending
  }

  function ensureState(accountId) {
    let state = accountStates.get(accountId)
    if (!state) {
      state = { creds: undefined, quota: undefined, quotaLoading: false }
      accountStates.set(accountId, state)
    }
    return state
  }

  /** Compute quota view (A seat, B paygo, C personal packs separately). */
  async function refreshAccountQuota(accountId, { force = false } = {}) {
    const account = settings.getAccount(accountId)
    if (!account) return undefined
    const state = ensureState(accountId)
    // Background refreshes (force=false) throttle to QUOTA_STALE_MS so the
    // periodic timer never hammers upstream console/credit APIs every minute;
    // explicit refreshes (force=true) always bypass the staleness gate.
    if (!force && state.quotaFetchedAt && Date.now() - state.quotaFetchedAt < QUOTA_STALE_MS) {
      return state.quota
    }
    if (state.quotaLoading && !force) return state.quota
    if (quotaInFlight.has(accountId)) return quotaInFlight.get(accountId)

    state.quotaLoading = true
    const promise = (async () => {
      try {
        const creds = await credStoreRef.current.describeAccountCredentials(account)
        state.creds = creds

        // B + A from console only when console email+password are configured.
        let consoleResult
        let seatBinding
        if (creds.console.configured) {
          const engine = getConsoleEngine(account)
          consoleResult = await engine.get(force)
        } else {
          consoleResult = { state: 'unconfigured' }
        }

        // Fetch model JWT (when model login exists) for personal packs AND identity check.
        let modelToken
        let modelUserId
        const needPersonal = account.edition === 'personal' || creds.model.loggedIn
        if (needPersonal && creds.model.loggedIn) {
          try {
            const session = await getTokenManager(account).get(false)
            modelToken = session.token
          } catch {
            modelToken = undefined
          }
        }
        if (modelToken) {
          const claims = decodeJwtPayload(modelToken) || {}
          const data = claims.data && typeof claims.data === 'object' ? claims.data : {}
          const rawUid = data.user_id ?? data.userId ?? data.uid ?? claims.user_id ?? claims.sub
          if (rawUid !== undefined && rawUid !== null && String(rawUid) !== '') modelUserId = String(rawUid)
        }

        let personalPacks = state.quota?.personal
        if (needPersonal && modelToken) {
          try {
            const oauthRec = await credStoreRef.current.readOAuthRecord(account.id)
            const hosts = [
              account.edition === 'enterprise' ? 'https://api.trae.cn' : undefined,
              account.apiHost,
              oauthRec?.payload?.host,
            ].filter(Boolean)
            personalPacks = await fetchPersonalPacks({ fetch: fetchFn, token: modelToken, hosts })
          } catch {
            personalPacks = { available: false, packs: [], reason: '模型登录态暂不可用，未读取个人积分' }
          }
        } else if (!modelToken) {
          personalPacks = { available: false, packs: [], reason: '未登录模型，暂未读取个人积分' }
        }

        // Cross-check identity: console `get_personal_quota` carries user_model_quota.user_id.
        // If BOTH model JWT user_id and console quota user_id are present and DIFFER,
        // refuse to display that console's seat balance as this model's balance.
        if (account.edition === 'enterprise' && creds.console.configured && modelUserId) {
          const engine = getConsoleEngine(account)
          try {
            const credsPair = await credStoreRef.current.readConsoleCredentials(account)
            if (engine.session && credsPair.email && credsPair.password) {
              const q = await engine.callApi(PATH_QUOTA, {}, credsPair, engine.generation)
              const qUid = q?.user_model_quota?.user_id
              if (qUid !== undefined && qUid !== null && String(qUid) !== '') {
                const consoleUserId = String(qUid)
                const match = consoleUserId === modelUserId
                const modelLabel = creds.model.oauth?.username || creds.model.oauth?.emailMasked || modelUserId.slice(0, 6) + '…'
                const consoleLabel = creds.console.emailMasked || consoleUserId.slice(0, 6) + '…'
                seatBinding = match
                  ? { checked: true, match: true }
                  : {
                      checked: true,
                      match: false,
                      modelUserLabel: modelLabel,
                      consoleUserLabel: consoleLabel,
                      reason: `模型登录身份（${modelLabel}）与企业控制台登录身份（${consoleLabel}）不是同一个成员。已拦截错误归属：该控制台席位是「${consoleLabel}」的余额，不是当前模型的额度。请为当前模型账号单独配置它自己的控制台邮箱密码，或清空此账号的控制台凭据。`,
                    }
              }
            }
          } catch { /* non-fatal: if identity lookup fails we do not block valid seat display */ }
        }

        state.quota = buildAccountQuotaView({
          account,
          consoleConfigured: creds.console.configured,
          consoleResult,
          personalPacks,
          seatBinding,
        })
        state.quotaError = undefined
      } catch (error) {
        state.quotaError = publicError(error)
      } finally {
        state.quotaLoading = false
        state.quotaFetchedAt = Date.now()
      }
      return state.quota
    })()
    quotaInFlight.set(accountId, promise)
    try { return await promise } finally { quotaInFlight.delete(accountId) }
  }

  /** Fetch models for account and persist catalogModels + default enabled selection. */
  async function ensureCatalog(accountId, force = false) {
    const account = settings.getAccount(accountId)
    if (!account) throw new TraeMultiError('ACCOUNT_NOT_FOUND', '账号不存在')
    const state = ensureState(accountId)
    try {
      const mgr = getTokenManager(account)
      const result = await fetchAccountCatalog({
        account,
        tokenManager: mgr,
        fetchFn,
        deviceName: hostName,
        logger: { warn: m => logger.warn(redactText(m)) },
      })

      await settings.updateAccount(accountId, prev => {
        const prevIds = new Set(prev.enabledModelIds || [])
        const nextCatalog = result.models.map(m => ({
          ...m,
          name: m.name || m.id,
          isNew: prev.catalogInitialized && !prevIds.has(m.id) ? true : undefined,
        }))
        let nextEnabled
        if (!prev.catalogInitialized || prev.enabledModelIds.length === 0 && prev.catalogModels.length === 0) {
          // First successful pull: check all chat models by default (user can uncheck anytime).
          nextEnabled = nextCatalog.map(m => m.id)
        } else {
          // Keep existing checked models that still exist; do NOT auto-check newly added ones.
          const catalogIds = new Set(nextCatalog.map(m => m.id))
          nextEnabled = prev.enabledModelIds.filter(id => catalogIds.has(id))
        }
        return {
          ...prev,
          catalogModels: nextCatalog,
          enabledModelIds: nextEnabled,
          catalogInitialized: true,
          catalogFetchedAt: result.fetchedAt,
          modelSource: result.channel,
        }
      })

      // Also load account identity (username / email) so PAT logins show who they belong to
      await refreshAccountIdentity(accountId, false).catch(() => {})

      notifyRouteModels(accountId)
      // Refresh quota in background (fire and forget)
      void refreshAccountQuota(accountId, { force: true })
      return settings.getAccount(accountId)
    } catch (error) {
      const pub = publicError(error)
      throw new TraeMultiError(pub.code, pub.message)
    }
  }

  /** Build full public snapshot for browser clients. Safe: zero secrets. */
  async function buildPublicState({ includeQuotaSummary = true } = {}) {
    if (!credHolder.current) {
      // Serve non-secret settings + UI prefs even before credentials service finishes mounting.
      return {
        accounts: settings.accounts.map(account => ({
          id: account.id, key: account.key, label: account.label, edition: account.edition,
          enabled: account.enabled, provider: providerOf(account), displayName: providerDisplayName(account),
          enabledModelIds: [...account.enabledModelIds], catalogModels: [], credentials: undefined, quota: undefined,
          settingsNotice: settings.loadWarning || undefined,
        })),
        ui: structuredClone(settings.ui),
        credentialsLoading: true,
        serverTime: Date.now(),
      }
    }
    const accounts = []
    for (const account of settings.accounts) {
      const state = ensureState(account.id)
      if (!state.creds) {
        try { state.creds = await credStoreRef.current.describeAccountCredentials(account) } catch { /* ignore */ }
      }
      accounts.push({
        id: account.id,
        key: account.key,
        label: account.label,
        labelCustom: account.labelCustom === true,
        edition: account.edition,
        enabled: account.enabled,
        apiHost: account.apiHost,
        gatewayHost: account.gatewayHost,
        consoleHost: account.consoleHost,
        loginHost: account.loginHost,
        provider: providerOf(account),
        displayName: providerDisplayName(account),
        enabledModelIds: [...account.enabledModelIds],
        catalogInitialized: account.catalogInitialized,
        catalogFetchedAt: account.catalogFetchedAt,
        modelSource: account.modelSource,
        catalogModels: account.catalogModels.map(m => ({
          id: m.id,
          name: m.name,
          configName: m.configName,
          contextWindow: m.contextWindow,
          outputTokens: m.outputTokens,
          efforts: m.efforts,
          multimodal: m.multimodal,
          maxMode: m.maxMode,
          isNew: m.isNew === true,
        })),
        credentials: state.creds,
        userInfo: state.userInfo,
        oauthFlow: oauthManager.getStatus(account.id),
        quota: state.quota,
        quotaLoading: state.quotaLoading === true,
        quotaFetchedAt: state.quotaFetchedAt,
        quotaError: state.quotaError,
      })
    }

    return {
      accounts,
      ui: structuredClone(settings.ui),
      settingsNotice: settings.loadWarning || undefined,
      serverTime: Date.now(),
    }
  }

  // --- Input validation helpers for HTTP actions ---

  function requireAccount(input) {
    const id = typeof input?.accountId === 'string' ? input.accountId : ''
    const account = settings.getAccount(id)
    if (!account) throw new TraeMultiError('ACCOUNT_NOT_FOUND', '找不到该账号（可能已被删除）')
    return account
  }

  function cleanStr(value, max = 200) {
    return typeof value === 'string' ? value.slice(0, max) : ''
  }

  /** Dispatch a UI action. Never accepts raw secret values via GET query. */
  async function handleAction(action, input) {
    switch (action) {
      case 'createAccount': {
        const edition = input?.edition === 'personal' ? 'personal' : 'enterprise'
        const draft = makeAccountDraft(edition, settings.accounts)
        if (typeof input.label === 'string' && input.label.trim()) { draft.label = input.label.trim().slice(0, 60); draft.labelCustom = true }
        const created = await settings.upsertAccount(draft)
        syncRegistrations()
        await refreshCredsInfo(created.id)
        void refreshAccountQuota(created.id, { force: true })
        return { ok: true, accountId: created.id }
      }

      case 'updateAccount': {
        const account = requireAccount(input)
        const patch = isObj(input.patch) ? input.patch : {}
        const allowed = {}
        if (typeof patch.label === 'string' && patch.label.trim()) {
          allowed.label = patch.label.trim().slice(0, 60)
          allowed.labelCustom = true
        } else if (patch.resetLabelCustom === true) {
          // Restore automatic naming from the upstream username (if already known)
          allowed.labelCustom = false
          const uname = String(ensureState(account.id).userInfo?.username || '').trim()
          if (uname) allowed.label = uname.slice(0, 60)
        }
        if (typeof patch.enabled === 'boolean') allowed.enabled = patch.enabled
        if ((patch.edition === 'enterprise' || patch.edition === 'personal') && patch.edition !== account.edition) {
          allowed.edition = patch.edition
          // Sync default endpoints for hosts that still equal the previous edition's defaults
          // (so switching enterprise -> personal makes OAuth open www.trae.cn, not enterprise console).
          const prevDefaults = editionDefaults(account.edition)
          const nextDefaults = editionDefaults(patch.edition)
          for (const k of ['apiHost', 'gatewayHost', 'consoleHost', 'loginHost']) {
            if (account[k] === prevDefaults[k] && typeof patch[k] !== 'string') allowed[k] = nextDefaults[k]
          }
        }
        for (const key of ['apiHost', 'gatewayHost', 'consoleHost', 'loginHost']) {
          if (typeof patch[key] === 'string' && patch[key].trim()) allowed[key] = patch[key].trim()
        }
        const prevRoute = providerOf(account)
        const prevLabel = account.label
        const updated = await settings.upsertAccount({ ...account, ...allowed })
        getTokenManager(updated)
        getConsoleEngine(updated)
        syncRegistrations()
        if (prevRoute !== providerOf(updated)) {
          try { ctx.emit('llm/adapters-updated') } catch { /* ignore */ }
        } else if (prevLabel !== updated.label) {
          refreshRouteLabel(updated.id)
        }
        // When edition changed and no catalog fetched yet, clear old edition catalog so it re-pulls for new edition.
        if (allowed.edition && allowed.edition !== account.edition && !input.keepCatalog) {
          await settings.updateAccount(account.id, prev => ({ ...prev, catalogModels: [], enabledModelIds: [], catalogInitialized: false }))
          notifyRouteModels(account.id)
        }
        await refreshCredsInfo(account.id)
        void refreshAccountQuota(account.id, { force: true })
        return { ok: true }
      }

      case 'deleteAccount': {
        const account = requireAccount(input)
        // 1. Dispose route & memory caches FIRST
        const handle = registrations.get(account.id)
        if (handle) { try { handle() } catch { /* ignore */ } registrations.delete(account.id) }
        adapters.delete(account.id)
        tokenManagers.get(account.id)?.reset()
        consoleEngines.get(account.id)?.reset()
        tokenManagers.delete(account.id)
        consoleEngines.delete(account.id)
        accountStates.delete(account.id)
        oauthManager.cancel(account.id)

        // 2. Remove from non-secret settings BEFORE wiping credentials: if the
        //    settings write fails we retry with secrets intact instead of leaving
        //    a half-deleted account whose PAT/OAuth records are already gone.
        await settings.removeAccount(account.id)

        // 3. Remove credentials owned by this plugin's own refs
        const ownedRefs = [account.patRef, account.consoleEmailRef, account.consolePasswordRef]
        for (const ref of ownedRefs) {
          try { await credStoreRef.current.removeRef(ref) } catch { /* ignore */ }
        }
        try { await credStoreRef.current.deleteOAuthRecord(account.id) } catch { /* ignore */ }
        return { ok: true }
      }

      case 'savePat': {
        const account = requireAccount(input)
        const pat = cleanStr(input.pat, 4096).trim()
        if (!pat) throw new TraeMultiError('VALIDATION', '请输入 PAT（或直接粘贴未过期的 Cloud-IDE JWT）')
        await credStoreRef.current.savePat(account, pat)
        getTokenManager(account).reset()
        ensureState(account.id).userInfo = undefined
        await refreshCredsInfo(account.id)
        // Fetch user info (username / email) right away so label defaults to upstream username
        await refreshAccountIdentity(account.id, true).catch(() => {})
        // Verify & pull models immediately after saving PAT ("验证并拉取模型").
        if (input.verify !== false) {
          try {
            const updated = await ensureCatalog(account.id, true)
            return { ok: true, verified: true, modelCount: updated.catalogModels.length }
          } catch (error) {
            return { ok: true, verified: false, error: publicError(error) }
          }
        }
        return { ok: true }
      }

      case 'clearModelAuth': {
        const account = requireAccount(input)
        await credStoreRef.current.clearPat(account)
        await credStoreRef.current.deleteOAuthRecord(account.id)
        getTokenManager(account).reset()
        ensureState(account.id).userInfo = undefined
        await refreshCredsInfo(account.id)
        void refreshAccountQuota(account.id, { force: true })
        return { ok: true }
      }

      case 'refreshIdentity': {
        const account = requireAccount(input)
        await refreshCredsInfo(account.id)
        const info = await refreshAccountIdentity(account.id, true)
        return { ok: true, userInfo: info }
      }

      case 'verifyModel': {
        const account = requireAccount(input)
        // Check credentials exist before pulling
        await refreshCredsInfo(account.id)
        const state = ensureState(account.id)
        if (!state.creds?.model?.loggedIn) {
          throw new TraeMultiError('MISSING_CREDENTIAL', '尚未配置模型登录凭据：请填入 PAT 或点击「一键浏览器授权登录」（控制台邮箱密码不能调模型）')
        }
        const updated = await ensureCatalog(account.id, true)
        return { ok: true, modelCount: updated.catalogModels.length, enabledCount: updated.enabledModelIds.length }
      }

      case 'startOAuth': {
        const account = requireAccount(input)
        const result = await oauthManager.start({
          account,
          onSuccess: () => {
            // After OAuth succeeds, auto-pull catalog and refresh quota.
            getTokenManager(account.id).reset()
            ensureState(account.id).userInfo = undefined
            void (async () => {
              await refreshCredsInfo(account.id)
              await refreshAccountIdentity(account.id, true).catch(() => {})
              try { await ensureCatalog(account.id, true) } catch { /* surfaced on next manual verify */ }
              void refreshAccountQuota(account.id, { force: true })
            })()
          },
        })
        await refreshCredsInfo(account.id)
        return { ok: true, ...result }
      }

      case 'cancelOAuth': {
        const account = requireAccount(input)
        oauthManager.cancel(account.id)
        return { ok: true }
      }

      case 'oauthStatus': {
        const account = requireAccount(input)
        return { ok: true, flow: oauthManager.getStatus(account.id), credentials: await credStoreRef.current.describeAccountCredentials(account) }
      }

      case 'saveConsole': {
        const account = requireAccount(input)
        const email = cleanStr(input.email, 200).trim()
        const password = typeof input.password === 'string' ? input.password : ''
        await credStoreRef.current.saveConsoleCredentials(account, email, password)
        getConsoleEngine(account).reset()
        await refreshCredsInfo(account.id)
        if (input.test !== false) {
          const engine = getConsoleEngine(account)
          const test = await engine.testConnection()
          void refreshAccountQuota(account.id, { force: true })
          if (!test.ok) return { ok: true, saved: true, connected: false, error: test.error }
          return { ok: true, saved: true, connected: true }
        }
        void refreshAccountQuota(account.id, { force: true })
        return { ok: true, saved: true }
      }

      case 'clearConsole': {
        const account = requireAccount(input)
        await credStoreRef.current.clearConsoleCredentials(account)
        getConsoleEngine(account).reset()
        await refreshCredsInfo(account.id)
        void refreshAccountQuota(account.id, { force: true })
        return { ok: true }
      }

      case 'setEnabledModels': {
        const account = requireAccount(input)
        const rawIds = Array.isArray(input.enabledModelIds) ? input.enabledModelIds : []
        const validIds = new Set(account.catalogModels.map(m => m.id))
        const enabled = [...new Set(rawIds.filter(id => typeof id === 'string' && validIds.has(id)))]
        await settings.updateAccount(account.id, prev => ({ ...prev, enabledModelIds: enabled, catalogInitialized: true }))
        notifyRouteModels(account.id)
        return { ok: true, enabledCount: enabled.length }
      }

      case 'refreshQuota': {
        const account = requireAccount(input)
        const quota = await refreshAccountQuota(account.id, { force: true })
        return { ok: true, quota }
      }

      case 'updateUi': {
        const patch = isObj(input.patch) ? input.patch : {}
        // Whitelist UI keys only.
        const allowed = {}
        for (const key of ['showComposerWidget', 'showAccount', 'showBalance', 'showReset']) {
          if (typeof patch[key] === 'boolean') allowed[key] = patch[key]
        }
        if (patch.composerPosition === 'inputRight' || patch.composerPosition === 'composerDock') allowed.composerPosition = patch.composerPosition
        const ui = await settings.updateUi(allowed)
        return { ok: true, ui }
      }

      default:
        throw new TraeMultiError('UNKNOWN_ACTION', `不支持的操作：${String(action).slice(0, 40)}`)
    }
  }

  /** Resolve quota for a given session's provider/model selection (composer readout). */
  async function resolveSessionQuota(provider, model, { force = false } = {}) {
    const owner = resolveRouteOwner(provider, settings.accounts)
    if (!owner) return { belongsToPlugin: false }

    const account = settings.getAccount(owner.accountId)
    if (!account) return { belongsToPlugin: false }
    const st = ensureState(account.id)
    // Refresh quota if missing or stale (> refresh interval or force).
    const stale = !st.quota || Date.now() - (st.quotaFetchedAt || 0) > QUOTA_STALE_MS
    if (force || stale) {
      await refreshAccountQuota(account.id, { force }).catch(() => {})
    }
    // Check whether the session's selected model is still enabled in this account.
    const modelDisabled = Boolean(model) && account.catalogInitialized && !account.enabledModelIds.includes(String(model))
    return {
      belongsToPlugin: true,
      accountId: account.id,
      provider: providerOf(account),
      label: account.label,
      edition: account.edition,
      displayName: providerDisplayName(account),
      modelDisabled,
      quota: st.quota,
      quotaLoading: st.quotaLoading === true,
    }
  }

  // --- HTTP handlers ---

  const handleState = async request => {
    try {
      const url = new URL(request.url)
      if (url.searchParams.get('refresh') === '1') {
        const onlyId = url.searchParams.get('accountId') || undefined
        await Promise.all(settings.accounts
          .filter(a => !onlyId || a.id === onlyId)
          .map(a => refreshAccountQuota(a.id, { force: true })))
      }
      const value = await buildPublicState()
      return Response.json({ ok: true, value }, { headers: JSON_HEADERS })
    } catch (error) {
      return Response.json({ ok: false, error: publicError(error) }, { status: 500, headers: JSON_HEADERS })
    }
  }

  const handleActionHttp = async request => {
    if (request.method !== 'POST') {
      return Response.json({ ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: '仅支持 POST 请求' } }, { status: 405, headers: JSON_HEADERS })
    }
    let body
    try { body = await request.json() } catch {
      return Response.json({ ok: false, error: { code: 'BAD_JSON', message: '请求体不是合法 JSON' } }, { status: 400, headers: JSON_HEADERS })
    }
    if (!isObj(body) || typeof body.action !== 'string') {
      return Response.json({ ok: false, error: { code: 'BAD_INPUT', message: '缺少 action 字段' } }, { status: 400, headers: JSON_HEADERS })
    }
    const input = isObj(body.input) ? body.input : {}
    try {
      const value = await handleAction(body.action, input)
      // Always attach fresh account list state so UI updates atomically without an extra roundtrip.
      const state = await buildPublicState()
      return Response.json({ ok: true, value, state }, { headers: JSON_HEADERS })
    } catch (error) {
      const pub = publicError(error)
      // Also redact if upstream message contained anything resembling the submitted secret.
      const extra = [input.pat, input.password].filter(s => typeof s === 'string' && s.length >= 6)
      const safePub = { code: pub.code, message: redactText(pub.message, extra) }
      logger.warn(`dsh-trae-cai: action "${body.action}" failed [${safePub.code}]`)
      return Response.json({ ok: false, error: safePub }, { status: 200, headers: JSON_HEADERS })
    }
  }

  const handleSessionQuota = async request => {
    try {
      const url = new URL(request.url)
      const provider = url.searchParams.get('provider') || ''
      const model = url.searchParams.get('model') || ''
      const force = url.searchParams.get('refresh') === '1'
      const value = await resolveSessionQuota(provider, model, { force })
      return Response.json({ ok: true, value }, { headers: JSON_HEADERS })
    } catch (error) {
      return Response.json({ ok: false, error: publicError(error) }, { status: 500, headers: JSON_HEADERS })
    }
  }

  // --- React to external credential edits ---

  const isOurRef = ref => settings.accounts.some(a =>
    ref === a.patRef || ref === a.consoleEmailRef || ref === a.consolePasswordRef
  )

  ctx.on('credentials/reference-updated', ref => {
    if (!isOurRef(ref)) return
    for (const account of settings.accounts) {
      if (ref !== account.patRef && ref !== account.consoleEmailRef && ref !== account.consolePasswordRef) continue
      if (ref === account.patRef) {
        getTokenManager(account).reset()
      } else {
        getConsoleEngine(account).reset()
      }
      void refreshCredsInfo(account.id).then(() => refreshAccountQuota(account.id, { force: true })).catch(() => {})
    }
  })

  ctx.on('credentials/record-updated', key => {
    for (const account of settings.accounts) {
      if (key === makeRecordKey(account.id)) {
        getTokenManager(account).reset()
        void refreshCredsInfo(account.id).catch(() => {})
        break
      }
    }
  })

  // --- Periodic background quota refresh (non-blocking, unref'd timer) ---
  // QUOTA_STALE_MS-paced: refreshAccountQuota(force:false) skips accounts whose
  // quota snapshot is still fresh, so each enabled account hits upstream at most
  // once per interval instead of every minute (upstream rate-limit safety).
  const initialTimer = setInterval(() => {
    if (disposed) return
    for (const account of settings.accounts) {
      if (!account.enabled) continue
      void refreshAccountQuota(account.id, { force: false }).catch(() => {})
    }
  }, QUOTA_STALE_MS)
  if (typeof initialTimer.unref === 'function') initialTimer.unref()

  // Register authenticated fetch routes on `connection`.
  ctx.inject(['connection'], child => {
    for (const [path, methods, handler] of [
      [STATE_ROUTE, ['GET'], originGuard(handleState)],
      [ACTION_ROUTE, ['POST'], originGuard(handleActionHttp)],
      [SESSION_QUOTA_ROUTE, ['GET'], originGuard(handleSessionQuota)],
    ]) {
      try {
        const reg = child.connection.fetch.register({
          path,
          methods,
          requestBody: 'buffered',
          fetch: handler,
        })
        if (reg && typeof reg.catch === 'function') {
          reg.catch(error => logger.warn(`dsh-trae-cai: route ${path} registration failed (${publicError(error).code})`))
        }
      } catch (error) {
        logger.warn(`dsh-trae-cai: route ${path} unavailable (${publicError(error).code})`)
      }
    }
  })

  ctx.effect(() => () => {
    disposed = true
    clearInterval(initialTimer)
    for (const handle of registrations.values()) {
      try { handle() } catch { /* ignore */ }
    }
    registrations.clear()
    for (const tm of tokenManagers.values()) tm.reset()
    for (const ce of consoleEngines.values()) ce.reset()
    for (const acc of settings.accounts) oauthManager.cancel(acc.id)
  }, 'dsh-trae-cai: dispose host state and adapters')

  // Populate per-account derived views once credentials are available.
  let credsInitialized = false
  async function initCredentialsDependent() {
    if (credsInitialized || !credHolder.current) return
    credsInitialized = true
    try {
      await Promise.all(settings.accounts.map(async a => {
        await refreshCredsInfo(a.id).catch(() => {})
        void refreshAccountIdentity(a.id, false)
      }))
    // Initial non-blocking quota load for configured accounts (cached; zero PAT prompts for unconfigured accounts).
    for (const account of settings.accounts) {
      const st = ensureState(account.id)
      if (st.creds?.console?.configured || (account.edition === 'personal' && st.creds?.model?.loggedIn)) {
        void refreshAccountQuota(account.id, { force: false }).catch(() => {})
      } else if (account.edition === 'enterprise' && !st.creds?.console?.configured) {
        // Compute the "missing console" / non-seat guidance view immediately without network.
        st.quota = buildAccountQuotaView({
          account,
          consoleConfigured: false,
          consoleResult: { state: 'unconfigured' },
          personalPacks: { available: false, packs: [], reason: '未读取' },
        })
      }
    }
    } catch { /* non-fatal init failure */ }
  }

  // Reactive bindings via ctx.inject: work regardless of startup order and re-bind on service remount.
  ctx.inject(['credentials'], child => {
    const svc = (() => { try { return child.get('credentials') } catch { return child.credentials } })()
    if (!svc) return
    credHolder.current = new CredentialStore(svc)
    credsInitialized = false
    for (const ce of consoleEngines.values()) ce.reset()
    // CRITICAL: credentials becoming ready MUST also reconcile model routes
    // (earlier llm injection may have run before settings/credentials were ready).
    syncRegistrations()
    void initCredentialsDependent().then(() => {
      // Once credentials are confirmed, refresh model catalog membership for the picker.
      for (const account of settings.accounts) notifyRouteModels(account.id)
      try { ctx.emit('llm/adapters-updated') } catch { /* ignore */ }
    }).catch(() => {})
  })

  ctx.inject(['llm'], child => {
    const llmSvc = (() => { try { return child.get('llm') } catch { return child.llm } })()
    if (!llmSvc) return
    llmService = llmSvc
    // Re-register routes on this llm service (clear stale handles first if service changed).
    for (const handle of registrations.values()) { try { handle() } catch { /* ignore */ } }
    registrations.clear()
    syncRegistrations()
    for (const routeHandle of registrations.values()) {
      try { ctx.emit('llm/models-updated', routeHandle._route) } catch { /* ignore */ }
    }
  })

  const ready = settings.load().then(async () => {
    syncRegistrations()
    await initCredentialsDependent().catch(() => {})
    // Emit llm/models-updated for every registered route so the GUI model picker
    // immediately refreshes its catalog (it only shows non-empty groups).
    for (const routeHandle of registrations.values()) {
      try { ctx.emit('llm/models-updated', routeHandle._route) } catch { /* ignore */ }
    }
    try { ctx.emit('llm/adapters-updated') } catch { /* ignore */ }
    logger.info(`dsh-trae-cai: host ready (${settings.accounts.length} account(s); routes: ${[...registrations.values()].map(h => h._route).join(', ') || 'none'})`)
    return true
  }).catch(error => {
    logger.warn(`dsh-trae-cai: initial load failed (${publicError(error).message})`)
    return false
  })

  return {
    ready,
    settings,
    get credentialStore() { return credHolder.current },
    oauthManager,
    accountStates,
    getPublicState: buildPublicState,
    handleAction,
    resolveSessionQuota,
    refreshAccountQuota,
    ensureCatalog,
    syncRegistrations,
    getAdapter: id => adapters.get(id),
    listProviderRoutes: () => [...registrations.values()].map(h => h._route),
  }
}
