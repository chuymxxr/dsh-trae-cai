/**
 * cai browser half (Client module).
 *
 * Slots used:
 *  - `settings.section` (+ `settings.section.icon`): account management page.
 *  - `conversation.input.right` / `conversation.composer.dock`: opt-in composer account switcher & balance chip.
 */
window.__ModuleLoader__.load({
  id: 'dsh-trae-cai',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    let createPortal
    try { createPortal = require('react-dom').createPortal } catch { createPortal = undefined }

    const PACKAGE = 'dsh-trae-cai'
    const NS = 'dshTraeMulti'
    const SECTION_ID = 'trae-multi'
    // Resolve API paths relative to the page base so sub-path reverse proxies work too.
    const API_BASE = (() => {
      try {
        const baseHref = document.querySelector?.('base')?.href || document.baseURI || globalThis.location?.href || '/'
        const u = new URL(baseHref, globalThis.location?.origin || 'http://localhost')
        const dir = u.pathname.endsWith('/') ? u.pathname : u.pathname.replace(/\/[^/]*$/, '/')
        return dir + 'api/dsh-trae-multi/'
      } catch {
        return '/api/dsh-trae-multi/'
      }
    })()
    const STATE_ROUTE = `${API_BASE}state`
    const ACTION_ROUTE = `${API_BASE}action`
    const SESSION_QUOTA_ROUTE = `${API_BASE}session-quota`
    const POLL_MS = 20_000

    const zh = {
      navLabel: 'TRAE 多账号',
      refreshing: '刷新中…',
      editionEnterprise: '企业版',
      editionPersonal: '个人版',
      sourceNone: '未配置',
      oauthSuccess: '浏览器授权成功！正在拉取模型…',
      oauthError: '授权未完成：{msg}',
      oauthCopied: '已复制授权链接',
      consoleRoleNote: '⚠️ 用途分工：这里的邮箱+密码【仅用于查询企业席位余额】，不能用来调模型！调模型请用上方 PAT 或「一键授权登录」。',
      consoleEmailPlaceholder: 'name@company.com',
      consolePassPlaceholderNew: '输入控制台登录密码',
      saveConsoleAndTest: '保存并测试余额连接',
      consoleSavedConnected: '控制台连接成功，席位余额已同步。',
      consoleSavedFailed: '已保存，但余额连接失败：{msg}',
      modelDisabledWarn: '提示：当前会话正选中此账号下的「{model}」，但你已在上方取消勾选。请在模型选择器中重新选择其它模型（不会自动切换到别的账号）。',
      oauthWaitingManual: '未能自动弹出系统浏览器，请复制下方授权链接到浏览器完成授权：',
      oauthCancelled: '已取消本次浏览器授权',

      // Account details dialog & composer chip
      close: '关闭',
      remaining: '剩余',
      used: '已用',
      total: '总额',
      unlimited: '不限量',
      usageUnknown: '已用未提供',
      resetAt: '重置/周期结束：{date}',
      rangeFallback: '控制台未提供完整区间，已按最近 30 天汇总',
      missingCostWarn: '有 {n} 条明细缺少金额字段（未当作 0 隐瞒），合计可能偏低',
      overageText: '已超出席位额度 ¥{n}',
      notSeatConfigured: '未配置控制台账号，暂无法读取席位余额',
      notSeatHint: '个人积分不与企业席位额度相加。可点击下方补填控制台凭据（仅查余额）。',
      packsCount: '共 {n} 个积分包',
      noPacks: '当前没有可用的个人积分包',
      modelsBreakdown: '按模型已用（Top）',
      quotaStaleWarn: '显示上次读取结果（本次刷新失败）',
      chipTooltip: '点击切换当前会话账号或查看席位明细；在「设置 → TRAE 多账号」管理账号',
    }

    const en = {
      navLabel: 'TRAE Multi',
      refreshing: 'Refreshing…',
      editionEnterprise: 'Enterprise',
      editionPersonal: 'Personal',
      sourceNone: 'None',
      oauthSuccess: 'Browser authorization succeeded! Fetching models…',
      oauthError: 'Authorization not completed: {msg}',
      oauthCopied: 'Authorization URL copied',
      consoleRoleNote: '⚠️ Scope: e-mail + password here is ONLY for querying enterprise seat balance. It CANNOT call models! Use PAT or one-click OAuth above for model calls.',
      consoleEmailPlaceholder: 'name@company.com',
      consolePassPlaceholderNew: 'Console login password',
      saveConsoleAndTest: 'Save & test balance connection',
      consoleSavedConnected: 'Console connected and seat balance synced.',
      consoleSavedFailed: 'Saved, but balance connection failed: {msg}',
      modelDisabledWarn: 'Note: current session is on "{model}" of this account, which you unchecked. Please choose another model in the picker (no silent account switch).',
      oauthWaitingManual: 'Could not open the system browser automatically. Copy the authorization link below into your browser:',
      oauthCancelled: 'Browser sign-in cancelled',

      close: 'Close',
      remaining: 'Remaining',
      used: 'Used',
      total: 'Total',
      unlimited: 'Unlimited',
      usageUnknown: 'usage not provided',
      resetAt: 'Resets: {date}',
      rangeFallback: 'Console omitted full range; summed over last 30 days',
      missingCostWarn: '{n} detail row(s) lacked cost (not hidden as zero); total may be low',
      overageText: 'Seat overage ¥{n}',
      notSeatConfigured: 'No console account configured — seat balance unavailable',
      notSeatHint: 'Personal credits are never added to enterprise seat quota. Add console credentials below (balance lookup only).',
      packsCount: '{n} pack(s)',
      noPacks: 'No active personal credit packs',
      modelsBreakdown: 'Usage by model (Top)',
      quotaStaleWarn: 'Showing last known data (refresh failed)',
      chipTooltip: 'Click to switch account for this session or view seat details; manage accounts in Settings -> TRAE Multi.',
    }

    function fill(text, params) {
      if (!params) return String(text)
      return String(text).replace(/\{(\w+)\}/g, (_, k) => params[k] !== undefined ? String(params[k]) : `{${k}}`)
    }

    // ---------------- Utilities ----------------

    function formatNum(value, maxDecimals) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
      if (typeof maxDecimals === 'number') {
        return value.toLocaleString('zh-CN', { minimumFractionDigits: Math.min(maxDecimals, 2), maximumFractionDigits: maxDecimals })
      }
      if (Math.abs(value) >= 10000) return value.toLocaleString('zh-CN', { maximumFractionDigits: 0 })
      if (Number.isInteger(value)) return String(value)
      return value.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')
    }

    function formatDate(ts) {
      if (!ts || !Number.isFinite(ts)) return '—'
      const d = new Date(ts)
      const pad = n => String(n).padStart(2, '0')
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
    }

    function formatShortDate(ts) {
      if (!ts || !Number.isFinite(ts)) return ''
      const d = new Date(ts)
      return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`
    }

    function errText(err) {
      if (!err) return ''
      if (typeof err === 'string') return err
      return err.message || String(err)
    }

    function packLineText(pack, t) {
      const symbol = pack.unit === 'currency' ? '¥' : ''
      const unitSuffix = pack.unit === 'currency' ? '' : ' 积分'
      if (pack.unlimited) return t('unlimited')
      if (pack.remaining !== null && pack.remaining !== undefined) return `${t('remaining')} ${symbol}${formatNum(pack.remaining)}${unitSuffix}`
      return `${t('remaining')}未提供`
    }

    /** Compact summary text for ONE account's primary book (never mixes A/B/C). */
    function primaryShortText(account, quota, t) {
      if (!account) return ''
      if (!account.enabled) return '已停用'
      const primary = quota && quota.primary
      if (!primary) return account.credentials?.model?.loggedIn ? '…' : t('sourceNone')
      switch (primary.kind) {
        case 'seat': {
          if (primary.remaining === null || primary.remaining === undefined) return '席位已用未提供'
          const mark = (primary.missingCostItems ?? 0) > 0 ? '≥' : ''
          return `余额 ¥${mark}${formatNum(primary.remaining)}`
        }
        case 'personal-non-seat': {
          const unit = primary.unit === 'currency' ? '¥' : ''
          const suffix = primary.unit === 'currency' ? '' : ' 积分'
          if (primary.remaining !== undefined && primary.remaining !== null) return `${t('remaining')} ${unit}${formatNum(primary.remaining)}${suffix}`
          if (primary.packCount > 1) return `${primary.packCount} 个积分包`
          return primary.pack ? packLineText(primary.pack, t) : t('usageUnknown')
        }
        case 'missing-console':
          return '未配控制台'
        case 'seat-mismatch':
          return '⚠ 席位归属不一致'
        case 'error':
          return '读取失败'
        case 'personal-packs':
          if (primary.packCount === 1) return packLineText(primary.pack, t)
          return t('packsCount', { n: primary.packCount })
        case 'personal-empty':
          return t('noPacks')
        case 'personal-unavailable':
          return account.credentials?.model?.loggedIn ? '积分未读取' : '未登录模型'
        default:
          return primary.detail || t('sourceNone')
      }
    }

    /** Primary reset/expiry time. */
    function primaryDate(quota) {
      const p = quota?.primary
      if (!p) return undefined
      if (p.resetTime) return p.resetTime
      if (p.kind === 'personal-non-seat' && p.expireTime) return p.expireTime
      if (p.kind === 'personal-packs' && p.packCount === 1 && p.pack?.endsAt) return p.pack.endsAt
      return undefined
    }

    // ---------------- Controller (shared external store) ----------------

    class MultiController {
      constructor() {
        this.listeners = new Set()
        this.state = {
          data: null, // { accounts, ui, settingsNotice? }
          phase: 'idle', // 'idle' | 'loading' | 'ready' | 'error'
          error: '',
          busyActions: new Set(),
          notice: null, // { tone, text }
          oauthFlows: {}, // accountId -> flow status (polled quickly while pending)
          expandedIds: null, // lazily initialized set of expanded account ids
        }
        this.disposed = false
        this._oauthTimers = {}
        this._oauthFailCounts = {}
        this._busyCounts = {}
        this.loadSeq = 0
        this.sessionListeners = new Set()
        this.sessionCache = new Map() // sessionKey -> { provider, model, data, at, loading }
        this._boundLoad = () => { void this.load(false) }
        // Navigation handler injected from apply(ctx) (uses soft ctx.get('settingsNavigation')).
        this.navigateToSettings = null
      }

      getSnapshot = () => this.state

      subscribe = listener => {
        this.listeners.add(listener)
        return () => this.listeners.delete(listener)
      }

      emit() {
        for (const l of [...this.listeners]) {
          try { l() } catch { /* listener isolation */ }
        }
      }

      patch(partial) {
        this.state = { ...this.state, ...partial }
        this.emit()
      }

      async load(force = false, accountId) {
        const seq = ++this.loadSeq
        if (!this.state.data) this.patch({ phase: 'loading' })
        try {
          const qs = force ? `?refresh=1${accountId ? `&accountId=${encodeURIComponent(accountId)}` : ''}` : ''
          const resp = await fetch(STATE_ROUTE + qs, { headers: { accept: 'application/json' } })
          let body
          try { body = await resp.json() } catch {
            throw new Error(resp.status === 404 ? '后端服务尚未就绪（可能刚重启），请点「重试」' : `服务响应异常（HTTP ${resp.status}），请点「重试」`)
          }
          if (!body || body.ok !== true) throw new Error(errText(body?.error || `HTTP ${resp.status}`))
          if (this.disposed || seq < this.loadSeq - 5) return
          this.patch({ data: body.value, phase: 'ready', error: '' })
          this.syncOauthPolling()
        } catch (error) {
          if (this.disposed) return
          this.patch({ phase: this.state.data ? 'ready' : 'error', error: errText(error) })
        }
      }

      async action(action, input = {}, options = {}) {
        const key = options.busyKey || `${action}:${input.accountId || ''}`
        this._busyCounts[key] = (this._busyCounts[key] || 0) + 1
        const busy = new Set(this.state.busyActions)
        busy.add(key)
        this.patch({ busyActions: busy, notice: options.silent ? this.state.notice : null })
        const releaseBusy = () => {
          this._busyCounts[key] = Math.max(0, (this._busyCounts[key] || 1) - 1)
          if (this._busyCounts[key] === 0) delete this._busyCounts[key]
          const nextBusy = new Set(this.state.busyActions)
          if (!this._busyCounts[key]) nextBusy.delete(key)
          return nextBusy
        }
        try {
          const resp = await fetch(ACTION_ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ action, input }),
          })
          let body
          try { body = await resp.json() } catch {
            throw new Error(resp.status === 404 ? '后端服务尚未就绪，请稍后重试' : `服务响应异常（HTTP ${resp.status}）`)
          }
          if (!body || body.ok !== true) {
            const msg = errText(body?.error || `HTTP ${resp.status}`)
            if (body && body.state) this.patch({ data: body.state })
            this.patch({ busyActions: releaseBusy(), notice: options.silent ? this.state.notice : { tone: 'error', text: msg } })
            this.syncOauthPolling()
            throw new Error(msg)
          }
          const nextBusy = releaseBusy()
          this.patch({ busyActions: nextBusy, data: body.state || this.state.data, phase: 'ready' })
          if (options.successMessage) this.patch({ notice: { tone: 'success', text: options.successMessage } })
          this.syncOauthPolling()
          return body.value
        } catch (error) {
          const nextBusy = releaseBusy()
          // Only set notice here for transport/unexpected failures not already surfaced above
          this.patch({ busyActions: nextBusy, ...(options.silent ? {} : { notice: { tone: 'error', text: errText(error) } }) })
          throw error
        }
      }

      async refreshOne(accountId) {
        try {
          const val = await this.action('refreshQuota', { accountId }, { silent: true })
          await this.load(false, accountId)
          return val
        } catch { return undefined }
      }

      syncOauthPolling() {
        if (this.disposed) return
        const accounts = this.state.data?.accounts || []
        const pending = accounts.filter(a => a.oauthFlow && a.oauthFlow.status === 'pending')
        const pendingIds = new Set(pending.map(a => a.id))
        // Immediately dispose timers for accounts no longer pending (cancelled, succeeded, removed)
        for (const id of Object.keys(this._oauthTimers)) {
          if (!pendingIds.has(id)) {
            clearInterval(this._oauthTimers[id])
            delete this._oauthTimers[id]
            delete this._oauthFailCounts[id]
          }
        }
        for (const a of pending) {
          if (!this._oauthTimers) this._oauthTimers = {}
          if (this._oauthTimers[a.id]) continue
          const timer = setInterval(async () => {
            if (this.disposed) { clearInterval(timer); return }
            try {
              // Use direct fetch without busy-flag churn on background poll
              const resp = await fetch(ACTION_ROUTE, {
                method: 'POST',
                headers: { 'content-type': 'application/json', accept: 'application/json' },
                body: JSON.stringify({ action: 'oauthStatus', input: { accountId: a.id } }),
              })
              const body = await resp.json()
              if (!body || body.ok !== true) throw new Error('oauthStatus failed')
              this._oauthFailCounts[a.id] = 0
              const val = body.value
              // Fold fresh credentials + flow status into cached data immediately
              if (this.state.data && val) {
                const nextAccounts = (this.state.data.accounts || []).map(acc => acc.id === a.id ? { ...acc, credentials: val.credentials || acc.credentials, oauthFlow: val.flow || acc.oauthFlow } : acc)
                this.patch({ data: { ...this.state.data, accounts: nextAccounts } })
              }
              if (val && val.flow && val.flow.status !== 'pending') {
                clearInterval(timer)
                delete this._oauthTimers[a.id]
                delete this._oauthFailCounts[a.id]
                if (val.flow.status === 'success') {
                  this.patch({ notice: { tone: 'success', text: this._t('oauthSuccess') } })
                  setTimeout(() => void this.load(false), 1500)
                } else if (val.flow.status === 'error' && val.flow.error) {
                  this.patch({ notice: { tone: 'error', text: this._t('oauthError', { msg: val.flow.error }) } })
                } else if (val.flow.status === 'cancelled') {
                  this.patch({ notice: { tone: 'warn', text: this._t('oauthCancelled') } })
                }
                void this.load(false)
              }
            } catch {
              this._oauthFailCounts[a.id] = (this._oauthFailCounts[a.id] || 0) + 1
              if (this._oauthFailCounts[a.id] >= 3) {
                clearInterval(timer)
                delete this._oauthTimers[a.id]
                delete this._oauthFailCounts[a.id]
                this.patch({ notice: { tone: 'error', text: '查询浏览器授权进度连续失败，已重新同步账号状态；如仍在等待授权可稍后刷新' } })
                void this.load(false)
              }
            }
          }, 2000)
          this._oauthTimers[a.id] = timer
        }
      }


      // Session selection lookup for composer readout
      getSessionQuota(sessionId, provider, model, force = false) {
        const key = `${sessionId || ''}|${provider || ''}|${model || ''}`
        const entry = this.sessionCache.get(key)
        if (!force && entry && (entry.loading || Date.now() - entry.at < 15_000)) return entry.data
        if (entry?.loading) return entry.data
        const slot = { loading: true, data: entry?.data, at: entry?.at || 0 }
        this.sessionCache.set(key, slot)
        const params = new URLSearchParams({ provider: provider || '', model: model || '', sessionId: String(sessionId || '') })
        if (force) params.set('refresh', '1')
        fetch(`${SESSION_QUOTA_ROUTE}?${params.toString()}`, { headers: { accept: 'application/json' } })
          .then(r => r.json())
          .then(body => {
            if (this.disposed) return
            if (body && body.ok) {
              this.sessionCache.set(key, { loading: false, data: body.value, at: Date.now() })
              for (const l of [...this.sessionListeners]) { try { l() } catch { /* ignore */ } }
            } else {
              slot.loading = false
              slot.at = Date.now()
              for (const l of [...this.sessionListeners]) { try { l() } catch { /* ignore */ } }
            }
          })
          .catch(() => { slot.loading = false; slot.at = Date.now() })
        return slot.data
      }

      subscribeSessions = listener => {
        this.sessionListeners.add(listener)
        return () => this.sessionListeners.delete(listener)
      }

      /** Pure read of cached session quota (never triggers network during render). */
      peekSessionQuota(sessionId, provider, model) {
        const key = `${sessionId || ''}|${provider || ''}|${model || ''}`
        return this.sessionCache.get(key)?.data
      }

      /** Open official Settings modal at `trae-multi` section and focus the account's console form. */
      openConsoleSettings(accountId) {
        try { this.navigateToSettings?.(accountId) } catch { /* fallback below */ }
        this.patch({ consoleFocusRequest: { accountId, nonce: Date.now() } })
      }

      dispose() {
        this.disposed = true
        if (this._oauthTimers) for (const t of Object.values(this._oauthTimers)) clearInterval(t)
        this.listeners.clear()
        this.sessionListeners.clear()
      }
    }

    // ---------------- Dialog focus trap ----------------

    function useDialogFocus(ref, onClose, active = true) {
      React.useEffect(() => {
        if (!active) return undefined
        const previous = document.activeElement
        const el = ref.current
        if (el) {
          const focusable = el.querySelector('.tm-dialogBody button, .tm-dialogBody input, input, button, [tabindex]:not([tabindex="-1"])')
          ;(focusable || el).focus()
        }
        const onKey = e => {
          if (e.key === 'Escape') { e.stopPropagation(); onClose() }
          if (e.key === 'Tab' && el) {
            const items = [...el.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])')]
            if (items.length === 0) return
            const first = items[0]
            const last = items[items.length - 1]
            if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus() }
            else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
          }
        }
        document.addEventListener('keydown', onKey, true)
        return () => {
          document.removeEventListener('keydown', onKey, true)
          try { previous?.focus?.() } catch { /* ignore */ }
        }
      }, [onClose, active])
    }

    // ---------------- Shared UI primitives (our own, themed) ----------------

    function Toggle({ checked, onChange, label, disabled, hint }) {
      return h('div', { className: 'tm-toggleRow' },
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': checked ? 'true' : 'false',
          'aria-label': label,
          disabled: disabled === true,
          className: 'tm-switch' + (checked ? ' is-on' : ''),
          onClick: () => onChange(!checked),
        }, h('span', { className: 'tm-switchThumb' })),
        h('div', { className: 'tm-toggleText' },
          h('div', { className: 'tm-toggleLabel', onClick: () => !disabled && onChange(!checked) }, label),
          hint ? h('div', { className: 'tm-muted tm-small' }, hint) : null,
        ),
      )
    }

    function ProgressBar({ percent }) {
      if (typeof percent !== 'number' || !Number.isFinite(percent)) return null
      const pct = Math.round(Math.max(0, Math.min(1, percent)) * 100)
      const toneClass = pct <= 15 ? ' is-low' : pct < 50 ? ' is-mid' : ' is-ok'
      return h('div', { className: 'tm-barWrap' },
        h('div', { className: 'tm-barTrack', role: 'progressbar', 'aria-valuenow': pct, 'aria-valuemin': 0, 'aria-valuemax': 100 },
          h('div', { className: 'tm-barFill' + toneClass, style: { width: `${pct}%` } }),
        ),
        h('span', { className: 'tm-barPct tm-muted' }, `${pct}%`),
      )
    }

    function Badge({ children, tone = 'neutral' }) {
      return h('span', { className: `tm-badge tm-badge-${tone}` }, children)
    }

    // ---------------- Quota detail view ----------------

    /** Inline console credential mini-form so "去补填" works directly inside any modal. */
    function InlineConsoleForm({ account, controller, t, onDone }) {
      const [email, setEmail] = React.useState('')
      const [pass, setPass] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [msg, setMsg] = React.useState(null)
      const submit = async () => {
        setBusy(true)
        setMsg(null)
        try {
          const val = await controller.action('saveConsole', { accountId: account.id, email: email.trim(), password: pass, test: true }, { silent: true })
          if (val?.connected) {
            setPass('')
            setEmail('')
            setMsg({ tone: 'success', text: t('consoleSavedConnected') })
            onDone?.()
          } else {
            setMsg({ tone: 'error', text: t('consoleSavedFailed', { msg: errText(val?.error) }) })
          }
        } catch (err) {
          setMsg({ tone: 'error', text: errText(err) })
        } finally {
          setBusy(false)
        }
      }
      return h('div', { className: 'tm-inlineConsoleForm' },
        h('div', { className: 'tm-muted tm-tiny' }, t('consoleRoleNote')),
        h('div', { className: 'tm-inline tm-mt6' },
          h('input', { type: 'text', autoComplete: 'off', className: 'tm-input tm-input-sm', placeholder: t('consoleEmailPlaceholder'), value: email, onChange: e => setEmail(e.target.value) }),
          h('input', { type: 'password', autoComplete: 'new-password', className: 'tm-input tm-input-sm', placeholder: t('consolePassPlaceholderNew'), value: pass, onChange: e => setPass(e.target.value) }),
          h('button', { type: 'button', className: 'tm-btn tm-btn-accent tm-btn-sm', disabled: busy || !email.trim() || !pass, onClick: () => { void submit() } }, busy ? '连接中…' : t('saveConsoleAndTest')),
        ),
        msg ? h('div', { className: `tm-small tm-mt4 ${msg.tone === 'success' ? 'tm-okText' : 'tm-errorText'}` }, msg.text) : null,
      )
    }

    function QuotaDetail({ account, controller, t, onGoConsole, onRefresh, busy }) {
      const [showInlineConsole, setShowInlineConsole] = React.useState(false)
      const quota = account.quota
      const primary = quota?.primary

      if (account.edition === 'personal') {
        const p = primary && primary.kind !== 'seat' ? primary : quota?.personal?.summary
        return h('div', { className: 'tm-books' },
          h('div', { className: 'tm-bookCard' },
            h('div', { className: 'tm-bookHead' },
              h('span', { className: 'tm-bookTitle' }, '个人积分余额'),
              h('button', { type: 'button', className: 'tm-btn tm-btn-sm', disabled: busy, onClick: onRefresh }, busy ? t('refreshing') : '刷新'),
            ),
            // Missing balance values are never faked as 0 (same rule as the host engine).
            (p && (p.remaining !== undefined || (p.totalBalance !== undefined && p.totalBalance !== null))
              ? h('div', { className: 'tm-bigNum' }, `${p.remaining ?? p.totalBalance} 积分`)
              : h('div', { className: 'tm-muted tm-small' }, primary?.detail || '登录模型后可查询个人积分')),
            p?.remainingPercent !== undefined && p?.remainingPercent !== null ? h(ProgressBar, { percent: p.remainingPercent }) : null,
          ),
        )
      }

      return h('div', { className: 'tm-books' },
        (quota?.stale || primary?.stale || account.quotaError) ? h('div', { className: 'tm-alert tm-alert-warn' },
          `${t('quotaStaleWarn')}${account.quotaError?.message ? `：${account.quotaError.message}` : quota?.errorMessage ? `：${quota.errorMessage}` : ''}`,
        ) : null,

        h('section', { className: 'tm-bookCard' },
          h('div', { className: 'tm-bookHead' },
            h('span', { className: 'tm-bookTitle' }, '企业席位额度'),
            h('div', { className: 'tm-inline' },
              quota?.fetchedAt ? h('span', { className: 'tm-muted tm-tiny' }, `${formatShortDate(quota.fetchedAt)} ${new Date(quota.fetchedAt).toTimeString().slice(0, 5)} 更新`) : null,
              h('button', { type: 'button', className: 'tm-btn tm-btn-sm', disabled: busy, onClick: onRefresh }, busy ? '刷新中…' : '刷新余额'),
            ),
          ),
          primary?.kind === 'seat' || (!quota?.seatMismatch && quota?.seat?.available && !primary) ? (() => {
            const s = quota.seat || primary
            const hasRemaining = s.remaining !== null && s.remaining !== undefined
            const partialMissing = (s.missingCostItems ?? 0) > 0
            const totalNum = Number(s.total) || 0
            const remainPct = hasRemaining && typeof (s.ratio ?? s.remainingPercent) === 'number' ? Math.max(0, Math.min(1, s.ratio ?? s.remainingPercent)) : null
            const remainPctInt = remainPct !== null ? Math.round(remainPct * 100) : null
            return h('div', null,
              h('div', { className: 'tm-kvGrid' },
                h('div', null, h('div', { className: 'tm-muted tm-small' }, t('total')), h('div', { className: 'tm-num' }, `¥${formatNum(totalNum, 0)}`)),
                h('div', null, h('div', { className: 'tm-muted tm-small' }, t('used')),
                  s.used !== null && s.used !== undefined ? h('div', { className: 'tm-num' }, `¥${formatNum(s.used, 2)}${partialMissing ? '*' : ''}`) : h('div', { className: 'tm-num tm-muted' }, t('usageUnknown'))),
                h('div', null, h('div', { className: 'tm-muted tm-small' }, t('remaining')),
                  hasRemaining
                    ? h('div', { className: 'tm-bigNum' }, `${partialMissing ? '≥ ' : ''}¥${formatNum(s.remaining, 2)}`)
                    : h('div', { className: 'tm-num tm-muted' }, '剩余暂不可算')),
              ),
              remainPct !== null ? h('div', { className: 'tm-barWrap' },
                h('div', { className: 'tm-barTrack', role: 'progressbar', 'aria-valuenow': remainPctInt, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-label': '剩余额度比例' },
                  h('div', { className: 'tm-barFill is-ok', style: { width: `${remainPctInt}%`, marginLeft: 'auto' } }),
                ),
                h('span', { className: 'tm-barPct tm-muted' }, `${remainPctInt}%`),
              ) : null,
              s.resetTime ? h('div', { className: 'tm-muted tm-small tm-mt4' }, t('resetAt', { date: formatDate(s.resetTime) })) : null,
              s.rangeFallback ? h('div', { className: 'tm-muted tm-small' }, t('rangeFallback')) : null,
              s.missingCostItems > 0 ? h('div', { className: 'tm-muted tm-small tm-warnText' }, t('missingCostWarn', { n: s.missingCostItems })) : null,
              s.overage > 0 ? h('div', { className: 'tm-warnText tm-small' }, t('overageText', { n: formatNum(s.overage) })) : null,
              Array.isArray(s.models) && s.models.length > 0 ? h('div', { className: 'tm-mt8' },
                h('div', { className: 'tm-muted tm-small' }, t('modelsBreakdown')),
                h('div', { className: 'tm-modelCosts' }, s.models.slice(0, 6).map(m => h('span', { key: m.name, className: 'tm-costPill' }, `${m.name}: ¥${formatNum(m.cost)}`))),
              ) : null,
            )
          })() : h('div', null,
            h('div', { className: 'tm-missingSeat' }, (primary?.kind === 'error' || primary?.kind === 'seat-mismatch') ? (primary.detail || primary.label) : t('notSeatConfigured')),
            h('p', { className: 'tm-muted tm-small' }, primary?.kind === 'missing-console' ? t('notSeatHint') : ''),
            (primary?.kind === 'missing-console' || primary?.kind === 'error' || primary?.kind === 'seat-mismatch') ? h('div', { className: 'tm-mt4' },
              h('div', { className: 'tm-inline tm-wrap' },
                h('button', {
                  type: 'button', className: 'tm-btn tm-btn-accent tm-btn-sm',
                  onClick: () => setShowInlineConsole(!showInlineConsole),
                }, primary?.kind === 'seat-mismatch' ? '更换本模型账号的控制台凭据' : primary?.kind === 'error' ? '检查/修改控制台凭据' : (showInlineConsole ? '收起补填框' : '填写控制台邮箱密码')),
                onGoConsole ? h('button', {
                  type: 'button', className: 'tm-linkBtn tm-small',
                  onClick: () => onGoConsole(account),
                }, '去设置页配置') : null,
              ),
              (showInlineConsole && controller) ? h(InlineConsoleForm, { account, controller, t, onDone: () => { setShowInlineConsole(false); onRefresh?.() } }) : null,
            ) : null,
          ),
        ),
      )
    }

    // ---------------- Account Card in Settings ----------------

    function AccountCard({ account, controller, t, initialExpanded }) {
      const cardRef = React.useRef(null)
      const [expanded, setExpanded] = React.useState(initialExpanded === true)
      const [showModels, setShowModels] = React.useState(false)
      const [showConsoleEdit, setShowConsoleEdit] = React.useState(false)
      const [modelSearch, setModelSearch] = React.useState('')
      const modelQueueRef = React.useRef(Promise.resolve())
      const [patInput, setPatInput] = React.useState('')
      const [consoleEmail, setConsoleEmail] = React.useState('')
      const [consolePass, setConsolePass] = React.useState('')
      const [labelInput, setLabelInput] = React.useState(account.label)
      const [labelEditing, setLabelEditing] = React.useState(false)
      const [localMsg, setLocalMsg] = React.useState(null)
      const [confirmDelete, setConfirmDelete] = React.useState(false)
      const [confirmClearModel, setConfirmClearModel] = React.useState(false)
      const [browserOpenedFailed, setBrowserOpenedFailed] = React.useState(false)

      React.useEffect(() => { setLabelInput(account.label) }, [account.label])

      // External request (from composer modal "补填控制台凭据") to open this card's console form
      React.useEffect(() => {
        const req = controller.state.consoleFocusRequest
        if (!req || req.accountId !== account.id) return undefined
        setExpanded(true)
        setShowConsoleEdit(true)
        let attempts = 0
        const tryFocus = () => {
          attempts++
          const el = document.getElementById(`tm-console-email-${account.id}`)
          if (el) {
            try { el.scrollIntoView({ behavior: 'smooth', block: 'center' }) } catch { el.scrollIntoView?.() }
            try { el.focus() } catch { /* ignore */ }
          } else if (attempts < 10) {
            setTimeout(tryFocus, 120)
          }
        }
        const timer = setTimeout(tryFocus, 80)
        return () => clearTimeout(timer)
      }, [controller, controller.state.consoleFocusRequest, account.id])

      const busy = action => controller.state.busyActions.has(`${action}:${account.id}`)
      const run = async (action, input, onResult) => {
        setLocalMsg(null)
        try {
          const val = await controller.action(action, { accountId: account.id, ...input }, { silent: true })
          onResult?.(val)
          return val
        } catch (err) {
          setLocalMsg({ tone: 'error', text: errText(err) })
          throw err
        }
      }

      const creds = account.credentials || {}
      const modelLoggedIn = Boolean(creds.model?.loggedIn)
      const flow = account.oauthFlow
      const consoleCreds = creds.console || {}
      const stateQuota = account.quota
      const uInfo = account.userInfo
      const identityLabel = modelLoggedIn
        ? (uInfo?.username || creds.model?.oauth?.username || account.label) + (uInfo?.emailMasked ? `（${uInfo.emailMasked}）` : '')
        : ''
      const seatMismatch = stateQuota?.seatBinding?.checked === true && stateQuota.seatBinding.match === false

      const filteredModels = React.useMemo(() => {
        const q = modelSearch.trim().toLowerCase()
        const all = account.catalogModels || []
        if (!q) return all
        return all.filter(m => m.id.toLowerCase().includes(q) || (m.name || '').toLowerCase().includes(q))
      }, [account.catalogModels, modelSearch])

      const enabledSet = new Set(account.enabledModelIds || [])
      const commitModels = computeNext => {
        modelQueueRef.current = modelQueueRef.current.then(async () => {
          const liveAcc = (controller.state.data?.accounts || []).find(a => a.id === account.id) || account
          const nextIds = computeNext(new Set(liveAcc.enabledModelIds || []), liveAcc)
          await controller.action('setEnabledModels', { accountId: account.id, enabledModelIds: nextIds }, { silent: true })
        }).catch(err => {
          setLocalMsg({ tone: 'error', text: `保存勾选失败：${errText(err)}` })
          void controller.load(false)
        })
      }
      const toggleModel = id => commitModels(cur => {
        if (cur.has(id)) cur.delete(id)
        else cur.add(id)
        return [...cur]
      })
      const setModelsBulk = ids => commitModels(() => [...ids])

      const submitPat = () => {
        const pat = patInput.trim()
        if (!pat) return
        run('savePat', { pat, verify: true }, val => {
          setPatInput('')
          if (val?.verified) {
            setLocalMsg({ tone: 'success', text: `验证成功，已拉取 ${val.modelCount || 0} 个模型` })
          } else {
            setLocalMsg({ tone: 'warn', text: `保存了但验证未通过：${errText(val?.error)}` })
          }
        }).catch(() => {})
      }

      const saveConsoleCreds = () => {
        run('saveConsole', { email: consoleEmail.trim(), password: consolePass, test: true }, val => {
          setConsolePass('')
          setConsoleEmail('')
          if (val?.connected) {
            setShowConsoleEdit(false)
            setLocalMsg({ tone: 'success', text: '控制台已连接，席位余额已更新' })
          } else {
            setLocalMsg({ tone: 'error', text: `已保存但连接失败：${errText(val?.error)}` })
          }
        }).catch(() => {})
      }

      const canSaveConsole = !busy('saveConsole') && Boolean((consoleEmail.trim() || consoleCreds.emailConfigured) && (consolePass || consoleCreds.passwordConfigured))
      const headerQuotaText = primaryShortText(account, stateQuota, t)

      return h('div', { ref: cardRef, id: `tm-card-${account.id}`, className: 'tm-card tm-v2Card' + (account.enabled ? '' : ' is-disabled') },
        // Clean summary header
        h('div', { className: 'tm-cardHead' },
          h('button', {
            type: 'button', className: 'tm-v2HeadMainBtn',
            onClick: () => setExpanded(!expanded),
          },
            h('div', { className: 'tm-v2HeadLeft' },
              h('span', { className: 'tm-v2Dot' + (modelLoggedIn ? ' is-ok' : '') }),
              h('span', { className: 'tm-cardTitle' }, account.label),
              h(Badge, { tone: account.edition === 'enterprise' ? 'info' : 'success' }, account.edition === 'enterprise' ? '企业' : '个人'),
              !modelLoggedIn ? h('span', { className: 'tm-warnText tm-small' }, '未登录模型') : null,
            ),
          ),
          h('div', { className: 'tm-v2HeadRight' },
            h('span', { className: 'tm-v2Quota' }, headerQuotaText || '—'),
            h(Toggle, {
              checked: account.enabled,
              label: '启用',
              onChange: v => run('updateAccount', { patch: { enabled: v } }).catch(() => {}),
            }),
            h('button', {
              type: 'button', className: 'tm-btn tm-btn-sm',
              onClick: () => setExpanded(!expanded),
            }, expanded ? '收起 ▴' : '设置 ▾'),
          ),
        ),

        expanded ? h('div', { className: 'tm-cardBody' },
          localMsg ? h('div', { className: `tm-alert tm-alert-${localMsg.tone}` },
            h('div', { className: 'tm-inline tm-spaceBetween' },
              h('span', null, localMsg.text),
              h('button', { type: 'button', className: 'tm-linkBtn', onClick: () => setLocalMsg(null) }, '关闭'),
            ),
          ) : null,
          seatMismatch ? h('div', { className: 'tm-alert tm-alert-warn' }, '⚠ 模型登录身份与控制台席位不是同一个人，已停止展示该席位余额。请核对下方凭据是否为本人账号。') : null,

          // Basic settings strip: name, enabled, provider route
          h('div', { className: 'tm-v2MetaBar' },
            h('span', { className: 'tm-muted tm-small' }, '名称：'),
            labelEditing
              ? h('span', { className: 'tm-inline' },
                  h('input', { className: 'tm-input tm-input-sm', style: { width: 140 }, maxLength: 40, value: labelInput, onChange: e => setLabelInput(e.target.value) }),
                  h('button', { type: 'button', className: 'tm-btn tm-btn-sm', disabled: busy('updateAccount') || !labelInput.trim(), onClick: () => { setLabelEditing(false); run('updateAccount', { patch: { label: labelInput.trim() } }).catch(() => {}) } }, '保存'),
                  h('button', { type: 'button', className: 'tm-linkBtn', onClick: () => { setLabelEditing(false); setLabelInput(account.label) } }, '取消'),
                )
              : h('span', { className: 'tm-inline tm-wrap' },
                  h('span', { className: 'tm-small' }, account.label),
                  h('span', { className: 'tm-muted tm-tiny' }, account.labelCustom ? '（自定义）' : '（默认读取账号用户名）'),
                  h('button', { type: 'button', className: 'tm-linkBtn', onClick: () => { setLabelInput(account.label); setLabelEditing(true) } }, '自定义'),
                  account.labelCustom && uInfo?.username ? h('button', {
                    type: 'button', className: 'tm-linkBtn',
                    title: `恢复默认用户名：${uInfo.username}`,
                    onClick: () => run('updateAccount', { patch: { resetLabelCustom: true } }).catch(() => {}),
                  }, '恢复默认') : null,
                ),
          ),

          // 1. Model login
          h('section', { className: 'tm-v2Section' },
            h('div', { className: 'tm-v2SecHead' },
              h('h4', { className: 'tm-v2SecTitle' }, '1. 模型登录'),
              h('span', { className: 'tm-muted tm-small' }, '用于调用 TRAE 模型（PAT 或浏览器授权二选一）'),
            ),
            modelLoggedIn ? h('div', { className: 'tm-v2StatusRow' },
              h('span', { className: 'tm-small' },
                h('span', { className: 'tm-okText' }, '● '),
                `已登录：${identityLabel}`,
                creds.model?.source === 'oauth' ? '（浏览器授权）' : '（PAT）',
              ),
              h('div', { className: 'tm-inline' },
                h('button', { type: 'button', className: 'tm-btn tm-btn-sm', disabled: busy('refreshIdentity'), onClick: () => run('refreshIdentity', {}).catch(() => {}) }, '刷新身份'),
                !confirmClearModel
                  ? h('button', { type: 'button', className: 'tm-btn tm-btn-sm', onClick: () => setConfirmClearModel(true) }, '退出登录')
                  : h('span', { className: 'tm-inline' },
                      h('button', { type: 'button', className: 'tm-btn tm-btn-danger tm-btn-sm', onClick: () => { setConfirmClearModel(false); run('clearModelAuth', {}).catch(() => {}) } }, '确认退出'),
                      h('button', { type: 'button', className: 'tm-linkBtn', onClick: () => setConfirmClearModel(false) }, '取消'),
                    ),
              ),
            ) : null,

            h('div', { className: 'tm-inline tm-mt8' },
              h('input', {
                type: 'password', autoComplete: 'new-password', className: 'tm-input tm-flex1',
                placeholder: modelLoggedIn ? '粘贴新 PAT 以更换（留空不改）' : '粘贴 PAT（个人访问令牌）',
                value: patInput, onChange: e => setPatInput(e.target.value),
                onKeyDown: e => { if (e.key === 'Enter' && patInput.trim()) submitPat() },
              }),
              h('button', {
                type: 'button', className: 'tm-btn tm-btn-accent', disabled: !patInput.trim() || busy('savePat'),
                onClick: submitPat,
              }, busy('savePat') ? '验证中…' : '保存并验证'),
            ),
            h('div', { className: 'tm-inline tm-mt8 tm-wrap' },
              h('button', {
                type: 'button', className: 'tm-btn tm-btn-sm',
                disabled: flow?.status === 'pending' || busy('startOAuth'),
                onClick: () => run('startOAuth', {}, val => {
                  setBrowserOpenedFailed(val?.opened === false)
                  if (val?.opened === false) setLocalMsg({ tone: 'warn', text: t('oauthWaitingManual') })
                }).catch(() => {}),
              }, flow?.status === 'pending' ? '等待浏览器授权…' : modelLoggedIn ? '改用浏览器授权登录' : '一键浏览器授权登录（免复制 PAT）'),
              flow?.status === 'pending' ? h('button', { type: 'button', className: 'tm-linkBtn', onClick: () => run('cancelOAuth', {}).catch(() => {}) }, '取消授权') : null,
            ),
            flow?.status === 'pending' ? h('div', { className: 'tm-v2OauthBox' },
              h('div', { className: 'tm-small' }, browserOpenedFailed ? t('oauthWaitingManual') : '浏览器已打开授权页，完成后自动返回。若未弹出可手动打开：'),
              h('div', { className: 'tm-inline tm-mt4' },
                h('input', { className: 'tm-input tm-input-sm tm-mono', readOnly: true, value: flow.authorizeUrl || '' }),
                h('button', { type: 'button', className: 'tm-btn tm-btn-sm', onClick: () => { navigator.clipboard?.writeText(flow.authorizeUrl || '').then(() => setLocalMsg({ tone: 'success', text: t('oauthCopied') })).catch(() => {}) } }, '复制链接'),
              ),
            ) : null,
            flow?.status === 'error' && flow.error ? h('div', { className: 'tm-small tm-errorText tm-mt4' }, `授权失败：${flow.error}`) : null,
          ),

          // 2. Enterprise seat & console (or personal summary)
          account.edition === 'enterprise' ? h('section', { className: 'tm-v2Section' },
            h('div', { className: 'tm-v2SecHead' },
              h('h4', { className: 'tm-v2SecTitle' }, '2. 企业席位余额'),
              h('span', { className: 'tm-muted tm-small' }, '需控制台邮箱密码查询（只查余额，不调模型）'),
            ),
            h(QuotaDetail, {
              account,
              controller,
              t,
              busy: busy('refreshQuota'),
              onRefresh: () => run('refreshQuota', {}).catch(() => {}),
              onGoConsole: () => setShowConsoleEdit(true),
            }),

            // Console credential compact row / form
            !showConsoleEdit && consoleCreds.configured && stateQuota?.primary?.kind === 'seat'
              ? h('div', { className: 'tm-v2StatusRow tm-mt8' },
                  h('span', { className: 'tm-muted tm-small' },
                    `控制台凭据：${consoleCreds.emailMasked || '已配置'}`,
                  ),
                  h('div', { className: 'tm-inline' },
                    h('button', { type: 'button', className: 'tm-btn tm-btn-sm', onClick: () => setShowConsoleEdit(true) }, '更换'),
                    h('button', { type: 'button', className: 'tm-linkBtn', onClick: () => run('clearConsole', {}).catch(() => {}) }, '清除'),
                  ),
                )
              : h('div', { className: 'tm-v2ConsoleForm' },
                  h('div', { className: 'tm-rowWrap' },
                    h('div', { className: 'tm-field tm-flex1' },
                      h('input', {
                        id: `tm-console-email-${account.id}`,
                        className: 'tm-input', type: 'text', autoComplete: 'off',
                        placeholder: consoleCreds.emailMasked ? `${consoleCreds.emailMasked}（重新输入可更换）` : '控制台邮箱',
                        value: consoleEmail, onChange: e => setConsoleEmail(e.target.value),
                      }),
                    ),
                    h('div', { className: 'tm-field tm-flex1' },
                      h('input', {
                        className: 'tm-input', type: 'password', autoComplete: 'new-password',
                        placeholder: consoleCreds.passwordConfigured ? '已保存密码（留空保持不变）' : '控制台密码',
                        value: consolePass, onChange: e => setConsolePass(e.target.value),
                        onKeyDown: e => { if (e.key === 'Enter' && canSaveConsole) saveConsoleCreds() },
                      }),
                    ),
                  ),
                  h('div', { className: 'tm-inline tm-mt6 tm-wrap' },
                    h('button', {
                      type: 'button', className: 'tm-btn tm-btn-accent tm-btn-sm', disabled: !canSaveConsole,
                      onClick: saveConsoleCreds,
                    }, busy('saveConsole') ? '连接测试中…' : '保存并测试连接'),
                    (consoleCreds.configured && stateQuota?.primary?.kind === 'seat') ? h('button', { type: 'button', className: 'tm-btn tm-btn-sm', onClick: () => { setShowConsoleEdit(false); setConsoleEmail(''); setConsolePass('') } }, '取消') : null,
                  ),
                ),
          ) : null,

          // 3. Model management
          h('section', { className: 'tm-v2Section' },
            h('div', { className: 'tm-v2SecHead tm-v2SecHeadClickable', onClick: () => setShowModels(!showModels) },
              h('h4', { className: 'tm-v2SecTitle' }, `${account.edition === 'enterprise' ? '3' : '2'}. 可用模型（已勾选 ${account.enabledModelIds?.length || 0} / ${account.catalogModels?.length || 0}）`),
              h('span', { className: 'tm-muted tm-small' }, showModels ? '收起 ▴' : '展开选择 ▸'),
            ),
            showModels ? h('div', { className: 'tm-mt6' },
              (account.catalogModels || []).length === 0
                ? h('div', { className: 'tm-muted tm-small' },
                    modelLoggedIn ? '尚未拉取到模型，点击下方按钮重新拉取。' : '请先在上方完成模型登录。',
                    modelLoggedIn ? h('button', { type: 'button', className: 'tm-btn tm-btn-sm tm-ml8', disabled: busy('verifyModel'), onClick: () => run('verifyModel', {}).then(v => setLocalMsg({ tone: 'success', text: `已拉取 ${v.modelCount} 个模型` })).catch(() => {}) }, '拉取模型') : null,
                  )
                : h(React.Fragment, null,
                    h('div', { className: 'tm-inline tm-wrap tm-mb6' },
                      h('input', { className: 'tm-input tm-input-sm tm-flex1', placeholder: '搜索模型名…', value: modelSearch, onChange: e => setModelSearch(e.target.value) }),
                      h('button', { type: 'button', className: 'tm-btn tm-btn-sm', onClick: () => setModelsBulk([...new Set([...(account.enabledModelIds || []), ...filteredModels.map(m => m.id)])]) }, '全选'),
                      h('button', { type: 'button', className: 'tm-btn tm-btn-sm', disabled: (account.enabledModelIds?.length || 0) === 0, onClick: () => { if (window.confirm('确认取消全部模型勾选？')) setModelsBulk([]) } }, '清空'),
                      h('button', {
                        type: 'button', className: 'tm-btn tm-btn-sm',
                        onClick: () => {
                          // "Recommended" = every model whose id is not a lightweight variant; no vendor names.
                          const preferred = (account.catalogModels || []).filter(m => !/lite|mini|flash/i.test(m.id))
                          setModelsBulk((preferred.length ? preferred : account.catalogModels).map(m => m.id))
                        },
                      }, '推荐'),
                      h('button', { type: 'button', className: 'tm-btn tm-btn-sm', disabled: busy('verifyModel'), onClick: () => run('verifyModel', {}, val => setLocalMsg({ tone: 'success', text: `已重新拉取 ${val.modelCount} 个模型` })).catch(() => {}) }, '刷新列表'),
                    ),
                    h('div', { className: 'tm-v2ModelGrid' },
                      filteredModels.map(m => h('label', { key: m.id, className: 'tm-v2ModelItem' },
                        h('input', { type: 'checkbox', checked: enabledSet.has(m.id), onChange: () => toggleModel(m.id) }),
                        h('span', { className: 'tm-small tm-ellipsis', title: m.id }, m.name || m.id),
                        m.maxMode ? h('span', { className: 'tm-tag' }, 'Max') : null,
                      )),
                    ),
                  ),
            ) : null,
          ),

          // Footer: delete account
          h('div', { className: 'tm-v2Footer' },
            !confirmDelete
              ? h('button', { type: 'button', className: 'tm-btn tm-btn-ghostDanger tm-btn-sm', onClick: () => setConfirmDelete(true) }, '删除此账号')
              : h('span', { className: 'tm-inline tm-wrap' },
                h('span', { className: 'tm-small' }, '确认删除此账号？（不会删除你的原始 PAT 密钥）'),
                h('button', { type: 'button', className: 'tm-btn tm-btn-danger tm-btn-sm', onClick: () => run('deleteAccount', {}).catch(() => {}) }, '确认删除'),
                h('button', { type: 'button', className: 'tm-btn tm-btn-sm', onClick: () => setConfirmDelete(false) }, '取消'),
              ),
          ),
        ) : null,
      )
    }

    // ---------------- Settings Section Page ----------------

    function SettingsSectionPage({ t, controller }) {
      const state = React.useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot)
      const data = state.data
      const ui = data?.ui || {}
      const accounts = data?.accounts || []
      const [creating, setCreating] = React.useState(null)

      const createAcc = async edition => {
        setCreating(edition)
        try {
          const val = await controller.action('createAccount', { edition }, { silent: true })
          if (val?.accountId) {
            setTimeout(() => {
              const el = document.getElementById(`tm-card-${val.accountId}`)
              try { el?.scrollIntoView({ behavior: 'smooth', block: 'start' }) } catch { /* ignore */ }
            }, 120)
          }
        } catch (err) {
          controller.patch({ notice: { tone: 'error', text: errText(err) } })
        } finally {
          setCreating(null)
        }
      }

      const setUi = patch => {
        void controller.action('updateUi', { patch }, { silent: true }).catch(err => {
          controller.patch({ notice: { tone: 'error', text: errText(err) } })
        })
      }

      return h('div', { className: 'tm-page' },
        h('div', { className: 'tm-pageHead' },
          h('div', null,
            h('h2', { className: 'tm-pageTitle' }, 'TRAE 多账号'),
            h('p', { className: 'tm-muted tm-pageSub' }, '管理模型登录、企业席位余额与可用模型。对话时在输入框旁点账号标签即可一键切换账号。'),
          ),
          h('div', { className: 'tm-pageActions' },
            h('button', { type: 'button', className: 'tm-btn', disabled: state.phase === 'loading', onClick: () => controller.load(true) }, state.phase === 'loading' ? '刷新中…' : '刷新全部'),
          ),
        ),

        h('div', { className: 'tm-v2AddBar' },
          h('button', { type: 'button', className: 'tm-btn tm-btn-accent', disabled: creating !== null, onClick: () => { void createAcc('enterprise') } }, creating === 'enterprise' ? '创建中…' : '+ 添加企业账号'),
          h('button', { type: 'button', className: 'tm-btn', disabled: creating !== null, onClick: () => { void createAcc('personal') } }, creating === 'personal' ? '创建中…' : '+ 添加个人账号'),
          h('span', { className: 'tm-muted tm-small' }, '点击卡片展开配置模型登录与控制台凭据'),
        ),

        state.notice ? h('div', { className: `tm-alert tm-alert-${state.notice.tone}` },
          h('div', { className: 'tm-inline tm-spaceBetween' },
            h('span', null, state.notice.text),
            h('button', { type: 'button', className: 'tm-linkBtn', onClick: () => controller.patch({ notice: null }) }, '关闭'),
          ),
        ) : null,

        state.phase === 'loading' && !data ? h('div', { className: 'tm-muted tm-pad16' }, '加载中…')
          : state.phase === 'error' && !data ? h('div', { className: 'tm-alert tm-alert-error' },
              h('span', null, `加载失败：${state.error}`),
              h('button', { type: 'button', className: 'tm-btn tm-mt6', onClick: () => controller.load(true) }, '重试'),
            )
          : accounts.length === 0 ? h('div', { className: 'tm-empty' },
            h('div', { className: 'tm-emptyTitle' }, '还没有配置账号'),
            h('p', { className: 'tm-muted' }, '点击上方「添加企业账号」，粘贴 PAT 并填写控制台邮箱密码即可开始使用。'),
          )
            : accounts.map(acc => h(AccountCard, {
              key: acc.id,
              account: acc,
              controller,
              t,
              initialExpanded: controller.state.consoleFocusRequest?.accountId === acc.id || accounts.length === 1,
            })),

        // Simple display preferences
        h('section', { className: 'tm-card tm-v2UiCard' },
          h('div', { className: 'tm-v2SecHead' },
            h('h4', { className: 'tm-v2SecTitle' }, '输入框显示设置'),
            h('span', { className: 'tm-muted tm-small' }, '控制对话框旁账号切换标签的外观'),
          ),
          h(Toggle, { checked: ui.showComposerWidget === true, onChange: v => setUi({ showComposerWidget: v }), label: '在输入框旁显示账号与席位标签（点击可切换账号）' }),
          ui.showComposerWidget === true ? h('div', { className: 'tm-v2SubToggles' },
            h(Toggle, { checked: ui.showAccount !== false, onChange: v => setUi({ showAccount: v }), label: '显示账号名' }),
            h(Toggle, { checked: ui.showBalance !== false, onChange: v => setUi({ showBalance: v }), label: '显示余额' }),
            h(Toggle, { checked: ui.showReset === true, onChange: v => setUi({ showReset: v }), label: '显示重置日期' }),
            h('div', { className: 'tm-inline' },
              h('span', { className: 'tm-small tm-muted' }, '位置'),
              h('select', {
                className: 'tm-input tm-input-sm', style: { width: 'auto' }, value: ui.composerPosition || 'inputRight',
                onChange: e => setUi({ composerPosition: e.target.value }),
              },
                h('option', { value: 'inputRight' }, '输入框右侧'),
                h('option', { value: 'composerDock' }, '输入框下方'),
              ),
            ),
          ) : null,
        ),
      )
    }

    // ---------------- Composer readout (opt-in) ----------------

    /**
     * Renders for a specific slot scope (`inputRight` or `composerDock`) so
     * switching `composerPosition` cleanly moves the single readout without duplication.
     */
    function ComposerReadout(props) {
      const { t, controller, slotPosition, modelStore, modelDirectory, sessionId } = props
      const snap = React.useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot)
      const [, forceTick] = React.useState(0)
      const [open, setOpen] = React.useState(false)
      const [expandedId, setExpandedId] = React.useState(null)
      const [switchError, setSwitchError] = React.useState('')
      const [switching, setSwitching] = React.useState(false)
      const chipDialogRef = React.useRef(null)
      const closeChipDialog = React.useCallback(() => setOpen(false), [])
      useDialogFocus(chipDialogRef, closeChipDialog, open)

      const ui = snap.data?.ui || {}
      let current = undefined
      try { current = modelStore ? modelStore.getSnapshot?.()?.current : undefined } catch { current = undefined }
      const provider = current && typeof current.provider === 'string' ? current.provider : undefined
      const model = current?.model
      const positionMatch = (ui.composerPosition || 'inputRight') === slotPosition
      const isOurRoute = Boolean(provider) && provider.startsWith('trae-multi-')
      // Render only when the current session uses one of this plugin's model routes.
      const shouldShow = positionMatch && ui.showComposerWidget === true && isOurRoute

      React.useEffect(() => {
        if (!modelStore?.subscribe) return undefined
        return modelStore.subscribe(() => forceTick(n => n + 1))
      }, [modelStore])

      React.useEffect(() => {
        return controller.subscribeSessions(() => forceTick(n => n + 1))
      }, [controller])

      React.useEffect(() => {
        // Side effects ONLY inside effect; never during render, never after conditional return
        if (!shouldShow || !provider) return undefined
        if (isOurRoute) controller.getSessionQuota(sessionId, provider, model, false)
        return undefined
      }, [controller, sessionId, provider, model, shouldShow, isOurRoute])

      // Strict gate AFTER all hooks so Hooks order never changes
      if (!shouldShow) return null

      const accounts = snap.data?.accounts || []

      // Keep the session's current model when the target account also has it enabled;
      // otherwise fall back to that account's first checked model. Never invent a model id.
      const pickTargetModel = (acc) => {
        const enabledIds = Array.isArray(acc.enabledModelIds) ? acc.enabledModelIds : []
        if (model && enabledIds.includes(model)) return model
        return enabledIds[0]
      }

      const doSwitch = async (targetProvider, targetModel, keepOpen = false) => {
        if (switching) return
        if (!targetModel) {
          setSwitchError('该账号尚未勾选任何模型，请先在「设置 → TRAE 多账号」勾选模型')
          return
        }
        setSwitchError('')
        setSwitching(true)
        try {
          if (modelDirectory && typeof modelDirectory.select === 'function') {
            try { await modelDirectory.load() } catch { /* catalog may already be loaded */ }
            const res = await modelDirectory.select({ provider: targetProvider, model: targetModel })
            if (res && res.ok === false) {
              setSwitchError(res.error?.message || String(res.error || '切换失败'))
              return
            }
          } else {
            setSwitchError('当前环境不支持直接切换模型，请点右下角模型选择器切换')
            return
          }
          if (!keepOpen) {
            setOpen(false)
          }
          controller.getSessionQuota(sessionId, targetProvider, targetModel, false)
        } catch (err) {
          setSwitchError(err?.message || String(err))
        } finally {
          setSwitching(false)
        }
      }

      // Render switch dialog body shared by all chip states
      const renderSwitchBody = () => {
        const switchItems = accounts.map(acc => {
          const isCurrentAcc = isOurRoute && provider === acc.provider
          const isExpanded = expandedId === acc.id
          const enabledIds = Array.isArray(acc.enabledModelIds) ? acc.enabledModelIds : []
          const models = (acc.catalogModels || []).filter(m => enabledIds.includes(m.id))
          return h('div', { key: acc.id, className: 'tm-switchItem' + (isCurrentAcc ? ' is-current' : '') },
            h('div', { className: 'tm-switchRow' },
              h('button', {
                type: 'button',
                className: 'tm-switchMainBtn',
                disabled: switching || acc.enabled === false,
                onClick: () => { void doSwitch(acc.provider, pickTargetModel(acc)) },
              },
                h('span', { className: 'tm-switchTitle' },
                  acc.label,
                  h(Badge, { tone: acc.edition === 'enterprise' ? 'info' : 'success' }, acc.edition === 'enterprise' ? t('editionEnterprise') : t('editionPersonal')),
                  isCurrentAcc ? h(Badge, { tone: 'success' }, '当前') : null,
                ),
                h('span', { className: 'tm-overviewRight' }, primaryShortText(acc, acc.quota, t)),
              ),
              h('button', {
                type: 'button',
                className: 'tm-btn tm-btn-sm tm-switchExpandBtn',
                title: '选择该账号下的具体模型',
                onClick: () => setExpandedId(isExpanded ? null : acc.id),
              }, isExpanded ? '收起' : `挑模型(${models.length})`),
            ),
            isExpanded ? h('div', { className: 'tm-switchModelGrid' },
              models.map(m => h('button', {
                type: 'button',
                key: m.id,
                className: 'tm-switchModelChip' + (isCurrentAcc && model === m.id ? ' is-active' : ''),
                disabled: switching,
                onClick: () => { void doSwitch(acc.provider, m.id) },
              }, m.name || m.id)),
            ) : null,
          )
        })
        return h('div', null,
          switchError ? h('div', { className: 'tm-alert tm-alert-warn tm-mt8' }, switchError) : null,
          switching ? h('div', { className: 'tm-muted tm-small tm-mt8' }, '正在切换当前会话模型…') : null,
          h('div', { className: 'tm-switchList' },
            ...switchItems,
          ),
          h('div', { className: 'tm-muted tm-small tm-mt12' }, '提示：点账号名一键切换（沿用当前模型），点「挑模型」指定具体模型。'),
        )
      }

      const renderSwitchDialog = (title, subtitle, detailAccount) => createPortal
        ? createPortal(
          h('div', { className: 'tm-overlay', onMouseDown: e => { if (e.target === e.currentTarget) setOpen(false) } },
            h('div', { ref: chipDialogRef, className: 'tm-dialog tm-dialog-sm', role: 'dialog', 'aria-modal': 'true', tabIndex: -1 },
              h('div', { className: 'tm-dialogHead' },
                h('div', null,
                  h('h3', { className: 'tm-dialogTitle' }, title),
                  h('div', { className: 'tm-muted tm-small' }, subtitle),
                ),
                h('button', { type: 'button', className: 'tm-btn tm-btn-sm', onClick: () => setOpen(false) }, t('close')),
              ),
              h('div', { className: 'tm-dialogBody' },
                renderSwitchBody(),
                detailAccount ? h('div', { className: 'tm-mt12' },
                  h('div', { className: 'tm-muted tm-small' }, `当前选中：${detailAccount.label}`),
                  h(QuotaDetail, {
                    account: detailAccount,
                    controller,
                    t,
                    busy: false,
                    onGoConsole: acc => {
                      setOpen(false)
                      if (acc?.id && controller.openConsoleSettings) controller.openConsoleSettings(acc.id)
                    },
                    onRefresh: () => { controller.getSessionQuota(sessionId, provider, model, true); controller.refreshOne(detailAccount.id) },
                  }),
                ) : null,
              ),
            ),
          ), document.body)
        : null

      if (!isOurRoute) return null

      // Pure cache read during render (fetching happens in useEffect above)
      const info = controller.peekSessionQuota(sessionId, provider, model)

      if (!info) {
        return h('span', { className: 'tm-chipWrap' },
          h('button', { type: 'button', className: 'tm-chip', onClick: () => setOpen(true) },
            ui.showAccount !== false ? h('span', { className: 'tm-chipAcc' }, 'TRAE') : null,
            h('span', { className: 'tm-chipMuted' }, '…'),
          ),
          open ? renderSwitchDialog('切换扣费账号', '选择这个会话接下来用哪个账号发消息') : null,
        )
      }
      const acct = info.accountId ? (snap.data?.accounts || []).find(a => a.id === info.accountId) : undefined
      const quota = info.quota
      const resetTs = primaryDate(quota)

      const showAccount = ui.showAccount !== false
      const showBalance = ui.showBalance !== false
      const showReset = ui.showReset === true && resetTs

      const pieces = []
      if (showAccount) pieces.push(h('span', { key: 'acc', className: 'tm-chipAcc' }, info.label || acct?.label || 'TRAE'))
      if (showBalance) {
        let text = primaryShortText(acct || { enabled: true, credentials: { model: { loggedIn: true } } }, quota, t)
        // primaryShortText for seat returns "剩余 ¥X"; in composer keep it compact
        pieces.push(h('span', { key: 'bal', className: 'tm-chipBal' }, text))
      }
      if (showReset) pieces.push(h('span', { key: 'rst', className: 'tm-chipMuted' }, formatShortDate(resetTs)))

      // Avoid a completely empty box when all sub-items are off: show a minimal discreet tag that opens settings info.
      if (pieces.length === 0) {
        pieces.push(h('span', { key: 'tag', className: 'tm-chipMuted' }, t('navLabel')))
      }

      const fullAccount = acct || {
        id: info.accountId || '__session__',
        label: info.label || 'TRAE',
        edition: info.edition || 'enterprise',
        credentials: { model: { loggedIn: true } },
        quota,
      }

      return h('span', { className: 'tm-chipWrap' },
        h('button', {
          type: 'button',
          className: 'tm-chip' + (info.modelDisabled ? ' is-warn' : ''),
          title: `点击切换当前会话扣费账号\n${(info.modelDisabled ? t('modelDisabledWarn', { model: model || '' }) + '\n' : '') + t('chipTooltip')}`,
          onClick: () => { const next = !open; setOpen(next); if (next) void controller.getSessionQuota(sessionId, provider, model, true) },
        },
          pieces,
          h('span', { className: 'tm-chipMuted' }, '▾'),
        ),
        open ? renderSwitchDialog(`${info.displayName || info.label || t('navLabel')}（点击切换）`, `${info.provider}${model ? ` · ${model}` : ''}`, fullAccount) : null,
      )
    }

    // ---------------- Glyphs ----------------

    function LayersGlyph({ size = 14 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', style: { flex: 'none' } },
        h('rect', { x: '3', y: '3', width: '11', height: '11', rx: '2.5' }),
        h('rect', { x: '10', y: '10', width: '11', height: '11', rx: '2.5' }),
      )
    }

    // ---------------- Styles (using only --dsw-alias-* theme tokens) ----------------

    const CSS = `
.tm-page { padding: 4px 0 28px; color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 1.55; max-width: 1080px; }
.tm-pageHead { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; flex-wrap: wrap; margin-bottom: 12px; }
.tm-pageTitle { margin: 0; font-size: 19px; font-weight: 600; line-height: 28px; color: var(--dsw-alias-label-primary); }
.tm-pageSub { margin: 4px 0 0; max-width: 680px; }
.tm-pageActions { display: flex; gap: 8px; }
.tm-empty { border: 1px dashed var(--dsw-alias-border-l2); border-radius: 12px; padding: 28px; text-align: center; background: var(--dsw-alias-bg-layer-1); margin-bottom: 16px; }
.tm-emptyTitle { font-size: 15px; font-weight: 600; margin-bottom: 6px; }
.tm-card { background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l2); border-radius: 12px; margin-bottom: 14px; overflow: hidden; }
.tm-card.is-disabled { opacity: 0.72; }
.tm-cardHead { display: flex; justify-content: space-between; align-items: center; gap: 10px; padding: 0; background: var(--dsw-alias-bg-layer-2); border-bottom: 1px solid var(--dsw-alias-border-l2); flex-wrap: wrap; }
.tm-cardTitle { font-size: 15px; font-weight: 600; }
.tm-cardBody { padding: 14px 16px; }
.tm-rowWrap { display: flex; gap: 12px; flex-wrap: wrap; margin-bottom: 8px; }
.tm-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; margin-bottom: 6px; }
.tm-flex1 { flex: 1 1 220px; }
.tm-input { box-sizing: border-box; width: 100%; min-width: 0; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); border: 1px solid var(--dsw-alias-border-l3); border-radius: 7px; padding: 7px 10px; font: inherit; font-size: 12.5px; outline: none; }
.tm-input:focus { border-color: var(--dsw-alias-state-business-primary); }
.tm-input-sm { padding: 5px 8px; font-size: 11.5px; }
.tm-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11.5px; }
.tm-inline { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.tm-wrap { flex-wrap: wrap; }
.tm-btn { appearance: none; cursor: pointer; font: inherit; font-size: 12px; font-weight: 500; padding: 7px 12px; border-radius: 7px; border: 1px solid var(--dsw-alias-border-l3); background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); white-space: nowrap; transition: background-color 120ms ease, border-color 120ms ease; }
.tm-btn:hover:not([disabled]) { background: var(--dsw-alias-bg-overlay); border-color: var(--dsw-alias-label-secondary); }
.tm-btn:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }
.tm-btn[disabled] { opacity: 0.5; cursor: not-allowed; }
.tm-btn-sm { padding: 4px 9px; font-size: 11.5px; }
.tm-btn-accent { background: var(--dsw-alias-button-primary-fill); border-color: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); }
.tm-btn-accent:hover:not([disabled]) { background: var(--dsw-alias-button-primary-hover); border-color: var(--dsw-alias-button-primary-hover); color: var(--dsw-alias-label-primary-foreground); }
.tm-btn-danger { background: transparent; border-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); font-weight: 600; }
.tm-btn-ghostDanger { background: transparent; border-color: transparent; color: var(--dsw-alias-state-error-primary); }
.tm-btn-ghostDanger:hover:not([disabled]) { background: transparent; border-color: var(--dsw-alias-state-error-primary); }
.tm-linkBtn { background: none; border: none; padding: 0; cursor: pointer; color: var(--dsw-alias-link); font: inherit; text-decoration: underline; text-underline-offset: 2px; }
.tm-badge { display: inline-flex; align-items: center; font-size: 11px; line-height: 18px; padding: 0 7px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l2); color: var(--dsw-alias-label-secondary); font-weight: 500; white-space: nowrap; }
.tm-badge-info { color: var(--dsw-alias-state-business-primary); border-color: var(--dsw-alias-state-business-primary); }
.tm-badge-success { color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-state-success-primary); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent); }
.tm-muted { color: var(--dsw-alias-label-secondary); }
.tm-small { font-size: 12px; }
.tm-tiny { font-size: 11px; }
.tm-okText { color: var(--dsw-alias-state-success-primary); font-weight: 600; }
.tm-warnText { color: var(--dsw-alias-state-warn-primary); font-weight: 500; }
.tm-errorText { color: var(--dsw-alias-state-error-primary); }
.tm-mt4 { margin-top: 4px; } .tm-mt6 { margin-top: 6px; } .tm-mt8 { margin-top: 8px; } .tm-mt12 { margin-top: 12px; }
.tm-ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tm-alert { border-radius: 8px; padding: 8px 11px; margin-bottom: 10px; font-size: 12px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); display: flex; justify-content: space-between; gap: 8px; }
.tm-alert-success { border-left: 3px solid var(--dsw-alias-state-success-primary); color: var(--dsw-alias-label-primary); }
.tm-alert-error { border-left: 3px solid var(--dsw-alias-state-error-primary); color: var(--dsw-alias-label-primary); }
.tm-alert-warn { border-left: 3px solid var(--dsw-alias-state-warn-primary); color: var(--dsw-alias-label-primary); }
.tm-books { display: flex; flex-direction: column; gap: 10px; }
.tm-bookCard { background: var(--dsw-alias-bg-base); border: 1px solid var(--dsw-alias-border-l1); border-radius: 9px; padding: 10px 12px; }
.tm-bookHead { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 8px; flex-wrap: wrap; }
.tm-bookTitle { font-weight: 600; font-size: 12.5px; }
.tm-kvGrid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; margin-bottom: 8px; }
.tm-bigNum { font-size: 20px; font-weight: 700; color: var(--dsw-alias-label-primary); font-variant-numeric: tabular-nums; }
.tm-num { font-size: 14px; font-weight: 600; font-variant-numeric: tabular-nums; }
.tm-barWrap { display: flex; align-items: center; gap: 10px; margin-top: 8px; width: 100%; }
.tm-barTrack { flex: 1; height: 6px; background: var(--dsw-alias-bg-base); border: 1px solid var(--dsw-alias-border-l1); border-radius: 999px; overflow: hidden; }
.tm-barFill { height: 100%; border-radius: 999px; transition: width 240ms ease; }
.tm-barFill.is-ok { background: var(--dsw-alias-state-success-primary); }
.tm-barFill.is-mid { background: var(--dsw-alias-state-warn-primary); }
.tm-barFill.is-low { background: var(--dsw-alias-state-error-primary); }
.tm-barPct { font-size: 12px; font-variant-numeric: tabular-nums; flex: none; min-width: 34px; text-align: right; }
.tm-modelCosts { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 4px; }
.tm-costPill { font-size: 11px; padding: 2px 7px; border-radius: 5px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); }
.tm-missingSeat { font-size: 12.5px; color: var(--dsw-alias-label-primary); font-weight: 600; }
.tm-inlineConsoleForm { margin-top: 8px; padding: 8px 10px; border: 1px dashed var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-layer-1); }
.tm-tag { font-size: 10px; line-height: 15px; padding: 0 4px; border-radius: 3px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-weight: 500; }

/* Toggle switch */
.tm-toggleRow { display: flex; align-items: flex-start; gap: 9px; margin: 6px 0; }
.tm-switch { flex: none; width: 36px; height: 20px; box-sizing: border-box; border-radius: 999px; border: 0; background: var(--dsw-alias-border-l3); position: relative; cursor: pointer; padding: 2px; margin-top: 2px; transition: background-color 140ms ease; }
.tm-switch.is-on { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); }
.tm-switch:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }
.tm-switchThumb { position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: var(--dsw-alias-switch-thumb); transition: transform 140ms ease; display: block; }
.tm-switch.is-on .tm-switchThumb { transform: translateX(16px); background: var(--dsw-alias-label-primary-foreground); }
.tm-toggleText { min-width: 0; flex: 1; }
.tm-toggleLabel { font-size: 12.5px; cursor: pointer; color: var(--dsw-alias-label-primary); }


/* Modal dialog */
.tm-overlay { position: fixed; inset: 0; z-index: 1200; background: rgba(0,0,0,0.42); display: flex; align-items: center; justify-content: center; padding: 24px; box-sizing: border-box; }
.tm-dialog { width: 680px; max-width: 100%; max-height: 86vh; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); border: 1px solid var(--dsw-alias-border-l2); border-radius: 14px; box-shadow: 0 20px 60px rgba(0,0,0,0.28); display: flex; flex-direction: column; outline: none; overflow: hidden; }
.tm-dialog-sm { width: 560px; }
.tm-dialogHead { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; padding: 15px 18px; border-bottom: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); }
.tm-dialogTitle { margin: 0; font-size: 15px; font-weight: 600; }
.tm-dialogBody { padding: 14px 18px; overflow-y: auto; }
.tm-overviewRight { font-size: 12px; font-weight: 600; white-space: nowrap; font-variant-numeric: tabular-nums; }

/* Composer chip */
.tm-chipWrap { display: inline-flex; align-items: center; position: relative; }
.tm-chip { appearance: none; font: inherit; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; height: 26px; padding: 0 9px; border-radius: 7px; border: 1px solid var(--dsw-alias-border-l1); background: transparent; color: var(--dsw-alias-label-secondary); font-size: 11.5px; white-space: nowrap; }
.tm-chip:hover { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-border-l2); }
.tm-chip.is-warn { border-color: var(--dsw-alias-state-warn-primary); color: var(--dsw-alias-label-primary); }
.tm-chipAcc { font-weight: 600; color: var(--dsw-alias-label-primary); }
.tm-switchList { display: flex; flex-direction: column; gap: 8px; margin-top: 8px; }
.tm-switchItem { border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); overflow: hidden; }
.tm-switchItem.is-current { border-color: var(--dsw-alias-state-business-primary); background: var(--dsw-alias-bg-layer-2); }
.tm-switchRow { display: flex; align-items: center; gap: 8px; padding: 6px 8px; }
.tm-switchMainBtn { flex: 1; min-width: 0; appearance: none; font: inherit; background: transparent; border: none; color: var(--dsw-alias-label-primary); cursor: pointer; display: flex; justify-content: space-between; align-items: center; gap: 10px; padding: 6px 6px; border-radius: 7px; text-align: left; }
.tm-switchMainBtn:hover:not([disabled]) { background: var(--dsw-alias-bg-overlay); }
.tm-switchMainBtn[disabled] { opacity: 0.6; cursor: not-allowed; }
.tm-switchTitle { display: inline-flex; align-items: center; gap: 6px; font-weight: 600; font-size: 13px; min-width: 0; flex-wrap: wrap; }
.tm-switchExpandBtn { flex: none; }
.tm-switchModelGrid { display: flex; flex-wrap: wrap; gap: 6px; padding: 6px 12px 12px; border-top: 1px dashed var(--dsw-alias-border-l1); }
.tm-switchModelChip { appearance: none; font: inherit; font-size: 11.5px; cursor: pointer; padding: 4px 9px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); }
.tm-switchModelChip:hover { border-color: var(--dsw-alias-state-business-primary); }
.tm-switchModelChip.is-active { border-color: var(--dsw-alias-state-business-primary); color: var(--dsw-alias-state-business-primary); font-weight: 600; }
.tm-v2Card { border-radius: 10px; }
.tm-v2Card.is-disabled { opacity: 0.65; }
.tm-v2HeadMainBtn { appearance: none; font: inherit; background: transparent; border: none; color: inherit; cursor: pointer; padding: 0; flex: 1; min-width: 0; text-align: left; display: block; }
.tm-v2HeadMainBtn:hover { background: transparent; }
.tm-v2HeadRight { display: flex; align-items: center; gap: 10px; flex: none; }
.tm-v2HeadRight .tm-toggleRow { margin-bottom: 0; }
.tm-v2HeadRight .tm-toggleLabel { font-size: 12px; font-weight: 400; }
.tm-v2HeadLeft, .tm-v2HeadRight { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 12px 14px; }
.tm-v2HeadLeft { flex: 1; min-width: 0; }
.tm-v2HeadRight { flex: none; padding-left: 0; }
.tm-v2Dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: var(--dsw-alias-border-l2); }
.tm-v2Dot.is-ok { background: var(--dsw-alias-state-success-primary, #22c55e); }
.tm-v2Quota { font-size: 13px; font-weight: 600; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-primary); }
.tm-v2MetaBar { display: flex; align-items: center; gap: 6px; padding: 6px 10px; background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; flex-wrap: wrap; margin-bottom: 12px; }
.tm-v2MetaBar .tm-toggleRow { margin-bottom: 0; }
.tm-v2MetaBar .tm-toggleLabel { font-size: 12px; font-weight: 400; }
.tm-v2Section { padding: 12px 0; border-top: 1px solid var(--dsw-alias-border-l1); }
.tm-v2Section:first-of-type { border-top: none; }
.tm-v2SecHead { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; flex-wrap: wrap; margin-bottom: 8px; }
.tm-v2SecHeadClickable { cursor: pointer; user-select: none; }
.tm-v2SecTitle { margin: 0; font-size: 13.5px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.tm-v2StatusRow { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; padding: 8px 10px; background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; }
.tm-v2OauthBox { margin-top: 8px; padding: 8px 10px; background: var(--dsw-alias-bg-layer-1); border-radius: 8px; }
.tm-v2ConsoleForm { margin-top: 8px; }
.tm-v2ModelGrid { display: grid; grid-template-columns: repeat(auto-fill, minmax(190px, 1fr)); gap: 6px; margin-top: 6px; max-height: 260px; overflow-y: auto; padding-right: 4px; }
.tm-v2ModelItem { display: flex; align-items: center; gap: 6px; padding: 6px 8px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 7px; cursor: pointer; background: var(--dsw-alias-bg-layer-1); min-width: 0; }
.tm-v2ModelItem:hover { border-color: var(--dsw-alias-border-l3); }
.tm-v2Footer { padding-top: 10px; border-top: 1px dashed var(--dsw-alias-border-l1); }
.tm-v2AddBar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 14px; }
.tm-v2UiCard { padding: 14px 16px; }
.tm-v2SubToggles { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 18px; margin-top: 6px; }
.tm-v2SubToggles .tm-toggleRow { margin-bottom: 0; }
.tm-v2SubToggles .tm-toggleLabel { font-size: 12px; font-weight: 400; }
.tm-spaceBetween { justify-content: space-between; width: 100%; }
.tm-spaceBetween > span:first-child { flex: 1; }
.tm-chipBal { font-variant-numeric: tabular-nums; }
.tm-chipMuted { color: var(--dsw-alias-label-secondary); font-size: 11px; }
`

    // ---------------- Module apply ----------------

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const controller = new MultiController()
        controller._t = (key, params) => {
          const bound = ctx.locale?.bind ? ctx.locale.bind(NS) : null
          const raw = bound ? bound(key) : (zh[key] || key)
          return fill(raw, params)
        }
        const t = controller._t

        // Wire official Settings navigation so settings buttons open this settings section.
        ctx.inject(['settingsNavigation'], scope => {
          controller.navigateToSettings = () => {
            scope.settingsNavigation?.open?.({ section: SECTION_ID })
          }
        })

        ctx.effect(() => ctx.locale.register(NS, { zh, en }), `${PACKAGE}: dictionaries`)
        ctx.effect(() => {
          const style = document.createElement('style')
          style.dataset.plugin = PACKAGE
          style.textContent = CSS
          document.head.appendChild(style)
          return () => style.remove()
        }, `${PACKAGE}: styles`)

        ctx.effect(() => {
          void controller.load(false)
          const timer = setInterval(() => {
            if (document.visibilityState !== 'hidden') void controller.load(false)
          }, POLL_MS)
          const onVisible = () => { if (document.visibilityState !== 'hidden') void controller.load(false) }
          document.addEventListener('visibilitychange', onVisible)
          return () => {
            clearInterval(timer)
            document.removeEventListener('visibilitychange', onVisible)
            controller.dispose()
          }
        }, `${PACKAGE}: state polling`)

        // 1. Settings page & nav icon
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: SECTION_ID,
          order: 37,
          label: () => t('navLabel'),
          locale: NS,
          inject: () => ({ t, controller }),
        }, SettingsSectionPage))

        try {
          ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
            name: 'settings.section.icon',
            id: SECTION_ID,
            locale: NS,
          }, (iconProps) => {
            const edge = typeof iconProps?.size === 'number' ? iconProps.size : 16
            return h(LayersGlyph, { size: edge })
          }))
        } catch { /* optional nav icon */ }

        // Composer account switcher chip, driven by modelDirectories
        ctx.inject(['slots', 'modelDirectories'], scope => {
          const noModelStore = { getSnapshot: () => ({ current: null }), subscribe: () => () => {} }
          const storeFor = sessionId => {
            try {
              const store = scope.modelDirectories.directoryFor(sessionId).store
              return store || noModelStore
            } catch {
              return noModelStore
            }
          }
          const dirFor = sessionId => {
            try { return scope.modelDirectories.directoryFor(sessionId) } catch { return undefined }
          }

          // Two position slots: only the matching `composerPosition` renders content.
          scope.slots.inject('conversation.input.right', () => scope.slots.register({
            name: 'conversation.input.right',
            id: 'trae-multi-quota',
            priority: 0,
            order: -5,
            locale: NS,
            inject: sessionId => ({
              t,
              controller,
              sessionId,
              slotPosition: 'inputRight',
              modelStore: storeFor(sessionId),
              modelDirectory: dirFor(sessionId),
            }),
          }, ComposerReadout))

          scope.slots.inject('conversation.composer.dock', () => scope.slots.register({
            name: 'conversation.composer.dock',
            id: 'trae-multi-quota',
            priority: 0,
            order: 20,
            locale: NS,
            inject: sessionId => ({
              t,
              controller,
              sessionId,
              slotPosition: 'composerDock',
              modelStore: storeFor(sessionId),
              modelDirectory: dirFor(sessionId),
            }),
          }, ComposerReadout))

        })
      },
    }
  },
})
