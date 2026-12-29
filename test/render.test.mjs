/**
 * Full component-tree render test for SettingsSectionPage
 * using real 2-account-shaped data (seat account + PAT-only credits account),
 * catching any ReferenceError / undefined field crash inside JSX components.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'

export async function runRenderTests() {
  const code = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  let spec = null
  const win = { __ModuleLoader__: { load: s => { spec = s } } }
  new Function('window', 'document', 'navigator', code)(win, { createElement: () => ({ dataset: {} }), head: { appendChild() {} }, addEventListener() {}, removeEventListener() {} }, {})

  let currentInstance = null
  function renderVNode(vnode) {
    if (vnode === null || vnode === undefined || typeof vnode === 'boolean') return null
    if (typeof vnode === 'string' || typeof vnode === 'number') return String(vnode)
    if (Array.isArray(vnode)) return vnode.map(renderVNode).filter(x => x !== null)
    if (!vnode.$$element) return vnode
    const { type, props } = vnode
    if (typeof type === 'function') {
      const inst = { hooks: [], cursor: 0, effects: [] }
      const prev = currentInstance
      currentInstance = inst
      let out
      try { out = type(props) } finally { currentInstance = prev }
      const rendered = renderVNode(out)
      for (const eff of inst.effects) eff()
      return rendered
    }
    if (type === miniReact.Fragment || typeof type === 'symbol') return renderVNode(props.children)
    return { tag: type, props: { ...props, children: renderVNode(props.children || []) } }
  }
  const miniReact = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ $$element: true, type, props: { ...(props || {}), children: children.flat(Infinity) } }),
    useState: initial => {
      const inst = currentInstance
      const i = inst.cursor++
      if (!(i in inst.hooks)) inst.hooks[i] = typeof initial === 'function' ? initial() : initial
      return [inst.hooks[i], v => { inst.hooks[i] = typeof v === 'function' ? v(inst.hooks[i]) : v }]
    },
    useRef: initial => {
      const inst = currentInstance
      const i = inst.cursor++
      if (!(i in inst.hooks)) inst.hooks[i] = { current: initial }
      return inst.hooks[i]
    },
    useEffect: (fn) => { currentInstance.cursor++; currentInstance.effects.push(fn) },
    useMemo: fn => { currentInstance.cursor++; return fn() },
    useCallback: fn => { currentInstance.cursor++; return fn },
    useSyncExternalStore: (_s, gs) => gs(),
  }

  const mod = spec.factory(id => id === 'react' ? miniReact : id === 'react-dom' ? { createPortal: x => x } : {})
  const baseAccount = (extra) => ({
    id: 'acc_1', key: 'a1', label: '账号A', edition: 'enterprise', enabled: true,
    apiHost: 'https://api.enterprise.trae.cn', gatewayHost: 'https://api.enterprise.trae.cn',
    consoleHost: 'https://console.enterprise.trae.cn', loginHost: 'https://console.enterprise.trae.cn',
    provider: 'trae-multi-a1', displayName: 'TRAE · 账号A（企业）',
    enabledModelIds: ['Kimi-K3.2-Flash'],
    catalogModels: [{ id: 'Kimi-K3.2-Flash', name: 'Kimi-K3.2-Flash', configName: 'kimi-k3.2-flash', contextWindow: 200000 }],
    catalogInitialized: true,
    oauthFlow: { status: 'idle' },
    ...extra,
  })
  const realData = {
    ui: { showComposerWidget: true, showAccount: true, showBalance: true, composerPosition: 'inputRight' },
    accounts: [
      baseAccount({
        userInfo: { username: '测试用户A', emailMasked: 'us***@example.com', userId: '123' },
        credentials: { model: { loggedIn: true, source: 'pat', oauth: {} }, console: { configured: true, emailMasked: 'us***@example.com' } },
        quota: {
          primary: { kind: 'seat', remaining: 286, remainingPercent: 0.57 },
          seat: { available: true, total: 500, used: 214, remaining: 286, ratio: 0.572, models: [{ name: 'Kimi', cost: 100 }] },
          paygo: { available: true, unlimited: true, limit: null },
          personal: { available: true, packs: [{ id: '1', name: '签到奖励', unit: 'credits', limit: 50, used: 0, remaining: 50, remainingPercent: 1 }], summary: { totalBalance: 600, totalQuota: 600, remainingPercent: 1 } },
        },
      }),
      baseAccount({
        id: 'acc_2', key: 'a2', provider: 'trae-multi-a2', label: '测试账号B',
        credentials: { model: { loggedIn: true, source: 'pat', oauth: {} }, console: { configured: false } },
        userInfo: { username: '测试用户B', emailMasked: 'us***@example.com', userId: '456' },
        quota: { primary: { kind: 'personal-non-seat', label: '个人积分（非企业席位）', remaining: 500, total: 500, remainingPercent: 1, unit: 'credits' }, personal: { available: true, packs: [], summary: { totalBalance: 500, totalQuota: 500, remainingPercent: 1 } } },
      }),
    ],
  }

  let settingsComp = null
  let settingsProps = null
  let footerComp = null
  let footerProps = null
  const cleanups = []
  mod.apply({
    locale: { register: () => () => {}, bind: () => k => k },
    effect: fn => { const c = fn(); if (typeof c === 'function') cleanups.push(c); return c },
    get: () => undefined,
    slots: {
      inject: (_name, fn) => (typeof fn === 'function' ? fn() : undefined),
      register: (opts, comp) => {
        if (opts.name === 'settings.section') { settingsComp = comp; settingsProps = opts.inject() }
        if (opts.name === 'sidebar.footer.action') { footerComp = comp; footerProps = { ...opts.inject(), wide: true } }
        return () => {}
      },
    },
    inject: (svcs, cb) => {
      if (!svcs.includes('settingsNavigation')) return
      cb({
        settingsNavigation: { open: () => {} },
        effect: fn => fn(),
        slots: { inject: () => {}, register: (opts, comp) => {
          if (opts.name === 'settings.section') { settingsComp = comp; settingsProps = opts.inject() }
          return () => {}
        } },
        modelDirectories: { directoryFor: () => ({ store: { getSnapshot: () => ({ current: null }), subscribe: () => () => {} } }) },
      })
    },
  })

  const origFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, value: realData }))
  let passed = 0
  let failed = 0
  try {
    for (const [label, fn] of [
      ['设置页完整渲染（含企业席位 + 仅 PAT 个人积分两类账号）', () => {
        settingsProps.controller.state = { ...settingsProps.controller.state, data: realData, phase: 'ready' }
        renderVNode(miniReact.createElement(settingsComp, settingsProps))
      }],
      ['展开态卡片与模型面板完整渲染（无 ReferenceError）', () => {
        settingsProps.controller.state = { ...settingsProps.controller.state, data: realData, phase: 'ready', activeModel: { provider: 'trae-multi-a1', model: 'Other-Model' } }
        renderVNode(miniReact.createElement(settingsComp, settingsProps))
        // Find all elements whose props.onClick exists and click expand buttons via our renderer's onClick simulation
        // Instead: monkey-patch React.useState initial values to force expand/showModels/showMore true
        const origUseState = miniReact.useState
        miniReact.useState = (init) => {
          const v = typeof init === 'function' ? init() : init
          if (v === false) return origUseState(true)
          return origUseState(init)
        }
        try {
          renderVNode(miniReact.createElement(settingsComp, settingsProps))
        } finally {
          miniReact.useState = origUseState
        }
      }],
      ['确认不注册任何 sidebar 卡片', () => {
        if (footerComp) throw new Error('sidebar.footer.action card must not be registered')
      }],
    ]) {
      try { fn(); passed++; process.stdout.write(`  ✓ ${label}\n`) }
      catch (e) { failed++; process.stderr.write(`  ✗ ${label}\n    ${e.stack}\n`) }
    }
  } finally {
    globalThis.fetch = origFetch
    for (const c of cleanups) { try { c() } catch { /* ignore */ } }
  }
  process.stdout.write(`\n[render] ${passed}/${passed + failed} passed\n`)
  if (failed) process.exitCode = 1
  return { passed, total: passed + failed, failed }
}
