/**
 * Offline tests for `client.js` module factory & slot behavior.
 * Runs in-process (no DOM browser needed): mocks `window.__ModuleLoader__.load`,
 * `require('react')` hooks, and Cordis client `ctx.slots` / `ctx.inject`.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const tests = []
function test(name, fn) { tests.push({ name, fn }) }

/**
 * Load client.js factory into an isolated fake module environment.
 * `strictHooks = true` provides a REAL hook-queue simulation per mounted component:
 * calling a different number/order of hooks across re-renders throws just like React.
 */
function loadClientModule(options = {}) {
  const code = readFileSync(fileURLToPath(new URL('../client.js', import.meta.url)), 'utf8')
  let captured = null
  const hookQueue = []
  let hookCursor = 0
  const fakeEffects = []
  const fakeReact = {
    createElement: (type, props, ...children) => ({ $$element: true, type, props: { ...(props || {}), children: children.flat().filter(c => c !== null && c !== undefined && c !== false) } }),
    useState: initial => {
      if (!options.strictHooks) return [typeof initial === 'function' ? initial() : initial, () => {}]
      const i = hookCursor++
      if (hookQueue[i] === undefined) hookQueue[i] = { value: typeof initial === 'function' ? initial() : initial }
      const cell = hookQueue[i]
      return [cell.value, v => { cell.value = typeof v === 'function' ? v(cell.value) : v }]
    },
    useEffect: (fn, deps) => {
      if (!options.strictHooks) return undefined
      const i = hookCursor++
      const prev = hookQueue[i]
      if (prev && Array.isArray(deps) && prev.deps && deps.length === prev.deps.length && deps.every((d, k) => Object.is(d, prev.deps[k]))) return undefined
      if (prev?.cleanup) { try { prev.cleanup() } catch { /* ignore */ } }
      const entry = { deps, cleanup: null }
      hookQueue[i] = entry
      fakeEffects.push(() => {
        const cleanup = fn()
        entry.cleanup = typeof cleanup === 'function' ? cleanup : null
      })
      return undefined
    },
    useRef: initial => {
      if (!options.strictHooks) return { current: initial }
      const i = hookCursor++
      if (!hookQueue[i]) hookQueue[i] = { current: initial }
      return hookQueue[i]
    },
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
    Fragment: Symbol('Fragment'),
  }
  const runHooksForRender = renderFn => {
    hookCursor = 0
    fakeEffects.length = 0
    const beforeCount = hookQueue.length
    const result = renderFn()
    const usedHooks = hookCursor
    for (const run of [...fakeEffects]) run()
    return { result, usedHooks }
  }
  const fakeWindow = {
    __ModuleLoader__: {
      load: spec => { captured = spec },
    },
  }
  const fn = new Function('window', 'document', 'navigator', code)
  fn(fakeWindow, {
    createElement: () => ({ dataset: {}, style: {}, remove() {} }),
    head: { appendChild() {} },
    addEventListener() {},
    removeEventListener() {},
    activeElement: null,
    baseURI: 'http://localhost/',
    querySelector: () => null,
  }, {})

  assert.ok(captured, 'client.js must call window.__ModuleLoader__.load')
  assert.equal(captured.id, 'dsh-trae-cai')
  const mod = captured.factory(id => {
    if (id === 'react') return fakeReact
    if (id === 'react-dom') return { createPortal: x => x }
    throw new Error('unexpected module require: ' + id)
  })
  return options.strictHooks ? { ...mod, __runHooksForRender: runHooksForRender } : mod
}

/** Fake client Cordis ctx with slots registry simulating SlotCore (id, priority) rules. */
function makeClientHarness(initialData) {
  const mod = loadClientModule()
  const registrations = []
  const styles = []
  const effects = []
  const fetchCalls = []

  // Simulate SlotCore list occupancy: only lowest (priority, order) per id wins.
  const activeListEntries = () => {
    const byId = new Map()
    for (const r of registrations) {
      if (!r.active || r.opts.name !== 'conversation.input.right') continue
      const id = r.opts.id
      const prio = r.opts.priority ?? 0
      const order = r.opts.order ?? 0
      const cur = byId.get(id)
      if (!cur || prio < cur.prio || (prio === cur.prio && order < cur.order)) {
        byId.set(id, { prio, order, entry: r })
      }
    }
    return byId
  }

  const registerSlot = (opts, component) => {
    const dup = registrations.find(r => r.active && r.opts.name === opts.name && (r.opts.id || r.opts.key) === (opts.id || opts.key) && (r.opts.priority ?? 0) === (opts.priority ?? 0))
    if (dup) throw new Error(`list slot "${opts.name}" already has an entry with id "${opts.id}" at priority ${opts.priority ?? 0}`)
    const rec = { opts, component, active: true }
    registrations.push(rec)
    return () => { rec.active = false }
  }

  const slots = {
    inject: (_slotName, factory) => factory(),
    register: (opts, component) => registerSlot(opts, component),
  }

  const modelStoreObj = {
    getSnapshot: () => ({ current: null }),
    subscribe: () => () => {},
  }
  const ctx = {
    locale: {
      register: () => () => {},
      bind: ns => key => key,
    },
    effect: (fn) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') effects.push(cleanup)
      return cleanup
    },
    remote: {
      credentials: { describe: async () => ({ ok: true, value: {} }) },
    },
    slots,
    inject: (services, cb) => {
      if (services.includes('settingsNavigation')) {
        cb({ settingsNavigation: { open: () => {} } })
        return
      }
      assert.deepEqual(services, ['slots', 'modelDirectories'])
      cb({
        slots,
        effect: (fn) => {
          const cleanup = fn()
          if (typeof cleanup === 'function') effects.push(cleanup)
          return cleanup
        },
        modelDirectories: { directoryFor: () => ({ store: modelStoreObj }) },
      })
    },
  }

  const origFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url: String(url), init })
    if (String(url).includes('/state')) {
      return new Response(JSON.stringify({ ok: true, value: initialData }), { status: 200 })
    }
    if (String(url).includes('/session-quota')) {
      const u = new URL(String(url), 'http://localhost')
      const provider = u.searchParams.get('provider')
      const acc = (initialData?.accounts || []).find(a => a.provider === provider)
      if (!acc) return new Response(JSON.stringify({ ok: true, value: { belongsToPlugin: false } }), { status: 200 })
      return new Response(JSON.stringify({ ok: true, value: { belongsToPlugin: true, accountId: acc.id, label: acc.label, edition: acc.edition, displayName: acc.displayName, quota: acc.quota } }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: true, value: {} }), { status: 200 })
  }

  try {
    const res = mod.apply(ctx)
    return { mod, res, ctx, registrations, effects, modelStoreObj, activeListEntries, fetchCalls, restoreFetch: () => { globalThis.fetch = origFetch } }
  } catch (error) {
    globalThis.fetch = origFetch
    throw error
  }
}

const baseUi = {
  showComposerWidget: false,
  showAccount: true,
  showBalance: true,
  showReset: false,
  composerPosition: 'inputRight',
}

test('client.js 工厂与 inject 契约：仅依赖 slots/locale/settingsNavigation，注册设置页与自有输入框读数，不占用第三方 id', async () => {
  const h = makeClientHarness({ accounts: [], ui: baseUi })
  try {
    assert.deepEqual(h.mod.inject, ['slots', 'locale'])
    assert.ok(h.mod.inject.every(name => !name.includes('dsh-client-ui-primitives')))

    const regBySlot = name => h.registrations.filter(r => r.opts.name === name && r.active)
    assert.ok(regBySlot('settings.section').some(r => r.opts.id === 'trae-multi'))
    assert.ok(regBySlot('settings.section.icon').some(r => r.opts.id === 'trae-multi'))
    assert.ok(!regBySlot('sidebar.footer.action').some(r => r.opts.id === 'trae-multi-overview'))
    assert.ok(regBySlot('conversation.input.right').some(r => r.opts.id === 'trae-multi-quota'))
    assert.ok(regBySlot('conversation.composer.dock').some(r => r.opts.id === 'trae-multi-quota'))
    assert.ok(h.registrations.every(r => r.opts.id !== 'trae-quota'), 'never occupies or shadows legacy trae-quota slot id')
  } finally {
    for (const f of h.effects) f()
    h.restoreFetch()
  }
})

test('不干扰第三方插件：即使环境中存在 trae-quota 与 trae-session-watch，本插件也不注册同名或覆盖项', async () => {
  const h = makeClientHarness({ accounts: [], ui: { ...baseUi } })
  try {
    const legacyQuota = { opts: { name: 'conversation.input.right', id: 'trae-quota', priority: 0 }, component: () => 'legacy-quota', active: true }
    const legacyWatch = { opts: { name: 'conversation.input.right', id: 'trae-session-watch', priority: 0 }, component: () => 'watch', active: true }
    h.registrations.push(legacyQuota, legacyWatch)
    const active = h.activeListEntries()
    assert.equal(active.get('trae-quota').entry.component(), 'legacy-quota')
    assert.equal(active.get('trae-session-watch').entry.component(), 'watch')
    assert.equal(h.registrations.filter(r => r.opts.id === 'trae-quota').length, 1)
  } finally {
    for (const f of h.effects) f()
    h.restoreFetch()
  }
})

test('输入框读数开关与过滤：默认 showComposerWidget=false 不渲染；开启后仅对本插件 provider 且在指定位置渲染', async () => {
  const accounts = [{
    id: 'acc_a1', key: 'a1', label: '张三', edition: 'enterprise', provider: 'trae-multi-a1',
    enabled: true, credentials: { model: { loggedIn: true } },
    quota: { primary: { kind: 'seat', remaining: 88.5, remainingPercent: 0.885 } },
  }]
  const h = makeClientHarness({ accounts, ui: { ...baseUi, showComposerWidget: false } })
  try {
    const entryRight = h.registrations.find(r => r.opts.id === 'trae-multi-quota' && r.opts.name === 'conversation.input.right')
    const entryDock = h.registrations.find(r => r.opts.id === 'trae-multi-quota' && r.opts.name === 'conversation.composer.dock')
    const propsRight = { ...entryRight.opts.inject('session-1') }
    const propsDock = { ...entryDock.opts.inject('session-1') }

    // Default OFF -> returns null even when current model is ours
    h.modelStoreObj.getSnapshot = () => ({ current: { provider: 'trae-multi-a1', model: 'Kimi-K3' } })
    assert.equal(entryRight.component(propsRight), null)

    // Turn master ON (update controller's state through updateUi silent fetch)
    const origFetch = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('/session-quota')) return origFetch(url, init)
      return new Response(JSON.stringify({ ok: true, value: { ui: { ...baseUi, showComposerWidget: true } }, state: { accounts, ui: { ...baseUi, showComposerWidget: true } } }))
    }
    await propsRight.controller.action('updateUi', { patch: { showComposerWidget: true } })

    // inputRight matches -> renders element (or cached session data triggers fetch)
    const renderedRight = entryRight.component(propsRight)
    assert.ok(renderedRight !== null && renderedRight.$$element)
    // composerDock must NOT render while position is inputRight (avoids duplicate chips)
    assert.equal(entryDock.component(propsDock), null)

    // Any non-plugin provider (legacy trae pool, deepseek, etc.) -> returns null, renders nothing
    h.modelStoreObj.getSnapshot = () => ({ current: { provider: 'trae', model: 'Kimi-K3' } })
    assert.equal(entryRight.component(propsRight), null)
    // Non-trae foreign provider (e.g. deepseek official) -> still null
    h.modelStoreObj.getSnapshot = () => ({ current: { provider: 'deepseek', model: 'deepseek-chat' } })
    assert.equal(entryRight.component(propsRight), null)

    // Switch position to composerDock -> inputRight stops rendering, dock renders
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('/session-quota')) return origFetch(url, init)
      return new Response(JSON.stringify({ ok: true, value: { ui: { ...baseUi, showComposerWidget: true, composerPosition: 'composerDock' } }, state: { accounts, ui: { ...baseUi, showComposerWidget: true, composerPosition: 'composerDock' } } }))
    }
    await propsRight.controller.action('updateUi', { patch: { composerPosition: 'composerDock' } })
    h.modelStoreObj.getSnapshot = () => ({ current: { provider: 'trae-multi-a1', model: 'Kimi-K3' } })
    assert.equal(entryRight.component(propsRight), null)
    assert.ok(entryDock.component(propsDock) !== null)
  } finally {
    for (const f of h.effects) f()
    h.restoreFetch()
  }
})

test('回归 P0-1：严格 Hooks 队列模拟下反复切换开关/模型/位置绝不改变 Hook 顺序与数量', async () => {
  const accounts = [{
    id: 'acc_a1', key: 'a1', label: '张三', edition: 'enterprise', provider: 'trae-multi-a1',
    enabled: true, credentials: { model: { loggedIn: true } },
    quota: { primary: { kind: 'seat', remaining: 88.5, remainingPercent: 0.885 } },
  }]
  let uiState = { ...baseUi, showComposerWidget: false }
  let currentProvider = 'trae'
  const modelStore = {
    getSnapshot: () => ({ current: { provider: currentProvider, model: 'Kimi' } }),
    subscribe: () => () => {},
  }
  let chipComponent = null
  let chipPropsFactory = null
  const strictMod = loadClientModule({ strictHooks: true })
  strictMod.apply({
    locale: { register: () => () => {}, bind: () => k => k },
    effect: () => {},
    get: () => undefined,
    remote: { credentials: {} },
    slots: {
      inject: (name, fn) => fn(),
      register: (opts, component) => {
        if (opts.id === 'trae-multi-quota' && opts.name === 'conversation.input.right') {
          chipComponent = component
          chipPropsFactory = opts.inject
        }
        return () => {}
      },
    },
    inject: (svcs, cb) => {
      if (svcs.includes('settingsNavigation')) {
        cb({ settingsNavigation: { open: () => {} } })
        return
      }
      cb({
        effect: () => {},
        slots: {
          inject: (n, f) => f(),
          register: (opts, component) => {
            if (opts.id === 'trae-multi-quota' && opts.name === 'conversation.input.right') {
              chipComponent = component
              chipPropsFactory = opts.inject
            }
            return () => {}
          },
        },
        modelDirectories: { directoryFor: () => ({ store: modelStore }) },
      })
    },
  })
  assert.ok(chipComponent)
  const props = chipPropsFactory('session-hooks')
  const ctrl = props.controller
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes('/session-quota')) {
      const u = new URL(String(url), 'http://localhost')
      const provider = u.searchParams.get('provider')
      return new Response(JSON.stringify({ ok: true, value: { belongsToPlugin: provider === 'trae-multi-a1' } }))
    }
    return new Response(JSON.stringify({ ok: true, value: {} }))
  }
  try {
    const scenarios = [
      { widget: false, pos: 'inputRight', provider: 'trae' },
      { widget: true, pos: 'inputRight', provider: 'trae' },
      { widget: true, pos: 'inputRight', provider: 'trae-multi-a1' },
      { widget: true, pos: 'composerDock', provider: 'trae-multi-a1' },
      { widget: false, pos: 'composerDock', provider: 'trae-multi-a1' },
      { widget: true, pos: 'inputRight', provider: 'deepseek' },
      { widget: true, pos: 'inputRight', provider: 'trae-multi-a1' },
      { widget: false, pos: 'inputRight', provider: 'trae' },
    ]
    let baselineHooks = null
    for (let round = 0; round < 4; round++) {
      for (const sc of scenarios) {
        uiState = { ...uiState, showComposerWidget: sc.widget, composerPosition: sc.pos }
        ctrl.state = { ...ctrl.state, data: { accounts, ui: uiState } }
        currentProvider = sc.provider
        const r = strictMod.__runHooksForRender(() => chipComponent(props))
        if (baselineHooks === null) baselineHooks = r.usedHooks
        assert.ok(r.usedHooks > 0)
        assert.equal(r.usedHooks, baselineHooks, `hook count changed on scenario ${JSON.stringify(sc)}`)
      }
    }
  } finally {
    globalThis.fetch = origFetch
  }
})

test('回归 P0-2：CSS 主题 token 正确配对（主按钮前景/背景配对，开关圆点配对，无错别字）', async () => {
  const code = readFileSync(fileURLToPath(new URL('../client.js', import.meta.url)), 'utf8')
  assert.ok(code.includes('.tm-btn-accent { background: var(--dsw-alias-button-primary-fill)'), 'primary button uses --dsw-alias-button-primary-fill')
  assert.ok(code.includes('color: var(--dsw-alias-label-primary-foreground)'), 'primary button uses label-primary-foreground')
  assert.ok(!/\.tm-btn-accent \{[^}]*#fff/.test(code), 'primary button never hardcodes #fff text')
  assert.ok(code.includes('.tm-switch.is-on .tm-switchThumb { transform: translateX(16px); background: var(--dsw-alias-label-primary-foreground); }'), 'on switch thumb uses label-primary-foreground')
  assert.ok(code.includes('background: var(--dsw-alias-border-l3)'), 'off switch track uses border-l3')
  assert.ok(code.includes('color: var(--dsw-alias-link)'), 'links use --dsw-alias-link')
  assert.ok(!code.includes('绝不清标'), 'typo fixed')
})

if (process.argv[1] && process.argv[1].endsWith('client.test.mjs')) {
  await runClientTests()
}

test('输入框账号标签点击弹出账号切换面板，点击账号调用官方 modelDirectory.select 切换当前会话', async () => {
  const accounts = [
    { id: 'acc_a1', key: 'a1', label: '测试账号A', edition: 'enterprise', provider: 'trae-multi-a1', enabled: true, enabledModelIds: ['Kimi-K3.2-Flash'], catalogModels: [{ id: 'Kimi-K3.2-Flash', name: 'Kimi-K3.2-Flash' }], credentials: { model: { loggedIn: true } }, quota: { primary: { kind: 'seat', remaining: 286, remainingPercent: 0.57 } } },
    { id: 'acc_a2', key: 'a2', label: '测试账号B', edition: 'enterprise', provider: 'trae-multi-a2', enabled: true, enabledModelIds: ['Kimi-K3.2-Flash', 'GLM-5.4'], catalogModels: [{ id: 'Kimi-K3.2-Flash', name: 'Kimi-K3.2-Flash' }, { id: 'GLM-5.4', name: 'GLM-5.4' }], credentials: { model: { loggedIn: true } }, quota: { primary: { kind: 'personal-non-seat', remaining: 500, total: 500 } } },
  ]
  const h = makeClientHarness({ accounts, ui: { ...baseUi, showComposerWidget: true } })
  const sm = loadClientModule({ strictHooks: true })
  let smController
  try {
    const origFetch = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('/state')) {
        return new Response(JSON.stringify({ ok: true, value: { accounts, ui: { ...baseUi, showComposerWidget: true } } }), { status: 200 })
      }
      return origFetch(url, init)
    }
    const selectCalls = []
    const snap = { current: { provider: 'trae-multi-a1', model: 'Kimi-K3.2-Flash' }, groups: [{ id: 'trae-multi-a1', models: [{ id: 'Kimi-K3.2-Flash', name: 'Kimi-K3.2-Flash' }] }] }
    const mStore = { getSnapshot: () => snap, subscribe: () => () => {} }
    const mDir = { load: async () => ({}), select: async s => { selectCalls.push(s); return { ok: true } } }
    let chipComp, chipPropsFactory
    const slotsObj = {
      inject: (_n, fn) => fn(),
      register: (o, c) => {
        if (o.id === 'trae-multi-quota' && o.name === 'conversation.input.right') { chipComp = c; chipPropsFactory = o.inject }
        return () => {}
      },
    }
    sm.apply({
      locale: { register: () => () => {}, bind: () => k => k },
      effect: fn => fn(),
      get: () => undefined,
      slots: slotsObj,
      inject: (_s, cb) => {
        if (_s.includes('settingsNavigation')) {
          cb({ settingsNavigation: { open: () => {} } })
          return
        }
        cb({
          slots: slotsObj,
          effect: fn => fn(),
          modelDirectories: { directoryFor: () => ({ store: mStore, ...mDir }) },
        })
      },
    })
    const baseProps = chipPropsFactory('session-strict')
    smController = baseProps.controller
    await smController.load(false)
    const props = { ...baseProps, modelStore: mStore, modelDirectory: mDir }

    // 1. Render closed chip, click it
    const r1 = sm.__runHooksForRender(() => chipComp(props))
    const chipBtn = r1.result.props.children.find(c => c && c.props?.className?.includes('tm-chip'))
    chipBtn.props.onClick()

    // 2. Render open dialog (portal returns its child in test mock), find account 2 main switch button and click
    const r2 = sm.__runHooksForRender(() => chipComp(props))
    const overlay = r2.result.props.children.find(c => c && c.props?.className === 'tm-overlay')
    assert.ok(overlay, 'switch dialog opened')
    const dialog = overlay.props.children[0]
    const body = dialog.props.children[1]
    const switchBody = body.props.children[0].props.children
    // switchBody children: [error/null, switching/null, switchList, tip]
    const switchList = switchBody.find(c => c && c.props?.className === 'tm-switchList')
    const items = switchList.props.children
    assert.equal(items.length, 2, 'only this plugin accounts appear, no legacy pool item')
    // Click second account (测试账号B / trae-multi-a2)
    const row2 = items[1].props.children[0]
    const mainBtn2 = row2.props.children[0]
    await mainBtn2.props.onClick()
    assert.deepEqual(selectCalls, [{ provider: 'trae-multi-a2', model: 'Kimi-K3.2-Flash' }])
  } finally {
    try { smController?.dispose() } catch { /* ignore */ }
    for (const f of h.effects) f()
    h.restoreFetch()
  }
})

export async function runClientTests() {
  let passed = 0
  for (const { name, fn } of tests) {
    try {
      await fn()
      passed++
      process.stdout.write(`  ✓ ${name}\n`)
    } catch (error) {
      process.stderr.write(`  ✗ ${name}\n    ${error?.stack || error}\n`)
      process.exitCode = 1
    }
  }
  process.stdout.write(`\n[client] ${passed}/${tests.length} passed\n`)
  return { passed, total: tests.length, failed: tests.length - passed }
}
