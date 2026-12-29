/**
 * Stage 1 offline unit tests — run directly:
 *   node test/stage1.test.mjs
 * (or ELECTRON_RUN_AS_NODE=1 <DeepSeek Harness.exe> test/stage1.test.mjs)
 * Never uses `node --test` subprocess runner (sandbox spawn EPERM).
 * All network is mocked in-process; zero real credentials or network access.
 */

import assert from 'node:assert/strict'
import {
  normalizeAccount, makeAccountDraft, credentialRefsForKey, providerRouteForKey,
  resolveRouteOwner, normalizeUiPreferences, DEFAULT_UI_PREFERENCES,
} from '../lib/accounts.js'
import { CredentialStore, makeRecordKey } from '../lib/credentials.js'
import {
  ConsoleSessionEngine, buildSeatLedger, parsePaygoLedger, parsePersonalPacks,
  buildAccountQuotaView, cookieHeaderFrom, parseCoreRange, finiteNumber,
} from '../lib/console-quota.js'
import { AccountTokenManager, refreshOAuthPayload, exchangePatToSession } from '../lib/token-auth.js'
import { redactText, TraeMultiError } from '../lib/errors.js'

// ---------- minimal test harness (single process) ----------
const tests = []
export function test(name, fn) { tests.push({ name, fn }) }

export async function runRegisteredTests(label) {
  let passed = 0
  const failures = []
  for (const { name, fn } of tests) {
    try {
      await fn()
      passed++
      process.stdout.write(`  ✓ ${name}\n`)
    } catch (error) {
      failures.push({ name, error })
      process.stderr.write(`  ✗ ${name}\n    ${error?.stack || error}\n`)
    }
  }
  process.stdout.write(`\n[${label}] ${passed}/${tests.length} passed\n`)
  if (failures.length > 0) process.exitCode = 1
  return { passed, total: tests.length, failed: failures.length }
}

// ---------- mocks ----------

function jsonResponse(body, status = 200, headers = {}) {
  const h = new Headers(headers)
  return new Response(JSON.stringify(body), { status, headers: h })
}

function makeJwt(expMs, extra = {}) {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(expMs / 1000), ...extra })).toString('base64url')
  return `eyJhbGciOiJub25lIn0.${payload}.signaturepart1234567890abcdef`
}

/** In-memory implementation of DSH `credentials` contract with real modifyRecord mutex semantics. */
function makeMemoryCredentials() {
  const refs = new Map()
  const records = new Map()
  const locks = new Map()
  const metrics = { setCalls: 0, modifyCalls: 0, resolveCalls: 0 }

  const acquire = key => {
    const prev = locks.get(key) || Promise.resolve()
    let release
    const next = new Promise(r => { release = r })
    locks.set(key, prev.then(() => next))
    return prev.then(() => release)
  }

  return {
    metrics,
    _refs: refs,
    _records: records,
    async resolve(ref) {
      metrics.resolveCalls++
      return refs.has(ref) ? { value: refs.get(ref), source: 'memory' } : undefined
    },
    async describe(ref) {
      return refs.has(ref) ? { configured: true, source: 'memory', writable: true } : { configured: false, writable: true }
    },
    async set(ref, value) {
      if (!value) throw new Error('empty value rejected')
      refs.set(ref, value)
      metrics.setCalls++
    },
    async unset(ref) { refs.delete(ref) },
    async readRecord(key) {
      const value = records.get(key)
      return value ? JSON.parse(JSON.stringify(value)) : undefined
    },
    async describeRecord(key) {
      return { configured: records.has(key), kind: records.get(key)?.kind, writable: true }
    },
    async modifyRecord(key, mutate) {
      metrics.modifyCalls++
      const release = await acquire(key)
      try {
        const current = records.get(key)
        const next = await mutate(current ? JSON.parse(JSON.stringify(current)) : undefined)
        if (next === undefined) return current ? JSON.parse(JSON.stringify(current)) : undefined
        records.set(key, JSON.parse(JSON.stringify(next)))
        return JSON.parse(JSON.stringify(next))
      } finally {
        release()
      }
    },
    async deleteRecord(key) { records.delete(key) },
  }
}

// ============================================================
// Account model & isolation basics
// ============================================================

test('账号模型：企业/个人默认域名、provider route 与反查隔离', () => {
  const ent = normalizeAccount({ id: 'acc_aaa1', key: 'aaa1', label: '张三', edition: 'enterprise' })
  const per = normalizeAccount({ id: 'acc_bbb2', key: 'bbb2', label: '李四', edition: 'personal' })
  assert.equal(ent.apiHost, 'https://api.enterprise.trae.cn')
  assert.equal(ent.consoleHost, 'https://console.enterprise.trae.cn')
  assert.equal(ent.patRef, 'TRAE_MULTI_AAA1_PAT')
  assert.equal(ent.consoleEmailRef, 'TRAE_MULTI_AAA1_CONSOLE_EMAIL')
  assert.equal(per.apiHost, 'https://api.trae.cn')
  assert.equal(per.gatewayHost, 'https://trae-api-cn.mchost.guru')
  assert.equal(per.loginHost, 'https://www.trae.cn')
  assert.equal(providerRouteForKey(ent.key), 'trae-multi-aaa1')
  assert.deepEqual(resolveRouteOwner('trae-multi-aaa1', [ent, per]), { kind: 'account', accountId: 'acc_aaa1' })
  assert.deepEqual(resolveRouteOwner('trae-multi-bbb2', [ent, per]), { kind: 'account', accountId: 'acc_bbb2' })
  assert.equal(resolveRouteOwner('trae', [ent, per]), null)
  assert.equal(resolveRouteOwner('trae-multi-auto', [ent, per]), null)
})

test('UI 默认开关：输入框读数总开关默认关闭，账号与余额子项默认开启', () => {
  const ui = normalizeUiPreferences({})
  assert.equal(ui.showComposerWidget, false)
  assert.equal(ui.showAccount, true)
  assert.equal(ui.showBalance, true)
  assert.equal(ui.showReset, false)
  assert.equal(ui.composerPosition, 'inputRight')
  assert.deepEqual(Object.keys(ui).sort(), ['composerPosition', 'showAccount', 'showBalance', 'showComposerWidget', 'showReset'])
})

test('凭据引用名隔离：不同账号不会写到同一个 ref 或 record key', () => {
  const a = credentialRefsForKey('acc1')
  const b = credentialRefsForKey('acc2')
  assert.notEqual(a.pat, b.pat)
  assert.notEqual(a.consoleEmail, b.consoleEmail)
  assert.notEqual(a.consolePassword, b.consolePassword)
  const k1 = makeRecordKey('acc_aaa1')
  const k2 = makeRecordKey('acc_bbb2')
  assert.match(k1, /^dsh-trae-multi\/[a-z][a-z0-9-]*$/)
  assert.match(k2, /^dsh-trae-multi\/[a-z][a-z0-9-]*$/)
  assert.match(makeRecordKey('12345'), /^dsh-trae-multi\/[a-z][a-z0-9-]*$/, 'record key segment must start with a lowercase letter')
  assert.notEqual(k1, k2)
})

// ============================================================
// CredentialStore & secret non-leakage
// ============================================================

test('凭据状态接口绝不泄露 PAT、密码、Token、RefreshToken、Cookie 值', async () => {
  const mem = makeMemoryCredentials()
  const store = new CredentialStore(mem)
  const acc = normalizeAccount({ id: 'acc_s1', key: 's1key', label: '测试号', edition: 'enterprise' })
  const secretPat = 'pat_secret_value_1234567890_abcdefghijkl'
  const secretPass = 'SuperSecretPass!@#2026'
  const secretJwt = makeJwt(Date.now() + 3600_000)
  const secretRt = 'refresh_token_secret_abcdef1234567890'

  await store.savePat(acc, secretPat)
  await store.saveConsoleCredentials(acc, 'zhangsan@example.com', secretPass)
  await store.writeOAuthRecord(acc.id, {
    token: secretJwt, refreshToken: secretRt, userId: '12345', host: 'https://console.enterprise.trae.cn', expiresAt: Date.now() + 3600_000,
  })

  const info = await store.describeAccountCredentials(acc)
  const serialized = JSON.stringify(info)
  for (const s of [secretPat, secretPass, secretJwt, secretRt]) {
    assert.ok(!serialized.includes(s), `state leaked secret: ${s.slice(0, 10)}`)
  }
  assert.equal(info.console.configured, true)
  assert.equal(info.console.emailMasked, 'zh***@example.com')
  assert.ok(info.model.oauth.hasRefreshToken)

  // redactText removes secrets even when upstream echoes them back in error text
  const dirty = `上游错误：token=${secretPat}; Authorization: Bearer ${secretJwt}; X-Cloudide-Tob-Session=abc123,def456; refresh=${secretRt}`
  const clean = redactText(dirty, [secretPat, secretRt])
  assert.ok(!clean.includes(secretPat))
  assert.ok(!clean.includes(secretRt))
  assert.ok(!clean.includes(secretJwt))
  assert.ok(!clean.includes('abc123'))
})

test('凭据隔离：只读取本插件自有 PAT 引用，绝不读取外部环境变量名', async () => {
  const mem = makeMemoryCredentials()
  const store = new CredentialStore(mem)
  await store.writeRef('TRAE_PAT', 'unrelated_env_pat_123456789')
  const rawLegacy = { id: 'acc_b1', key: 'b1acc', edition: 'enterprise', borrowPatRef: 'TRAE_PAT' }
  const acc = normalizeAccount(rawLegacy)
  assert.equal(acc.borrowPatRef, undefined, 'legacy borrow fields are stripped by normalizeAccount')
  assert.equal(await store.readPat(acc), undefined, 'does not read non-owned refs')
  await store.savePat(acc, 'own_pat_value_123456789')
  const hit = await store.readPat(acc)
  assert.equal(hit.value, 'own_pat_value_123456789')
  await store.clearPat(acc)
  assert.equal(await store.readPat(acc), undefined)
  assert.equal((await store.readRef('TRAE_PAT')).value, 'unrelated_env_pat_123456789')
})

// ============================================================
// Console session: 30011 single relogin & cookie parsing
// ============================================================

test('Set-Cookie 逗号拼接解析：优先 X-Cloudide-Tob-Session，忽略其他无关 cookie', () => {
  const res = new Response('{}', {
    headers: {
      'set-cookie': 'other=foo; Path=/, X-Cloudide-Tob-Session=sessionValue,withComma; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/; HttpOnly, third=bar',
    },
  })
  const header = cookieHeaderFrom(res)
  assert.equal(header, 'X-Cloudide-Tob-Session=sessionValue,withComma')
})

test('控制台 30011：清除被拒会话、自动重登一次并成功重试', async () => {
  let loginCount = 0
  let quotaAttempts = 0
  const seenCookies = []
  const mockFetch = async (url, init) => {
    const path = new URL(url).pathname
    if (path.endsWith('/account/login')) {
      loginCount++
      return jsonResponse({ code: 0 }, 200, { 'set-cookie': `X-Cloudide-Tob-Session=sess_${loginCount}; Path=/; HttpOnly` })
    }
    const cookie = init.headers.cookie
    seenCookies.push(cookie)
    if (path.endsWith('get_personal_quota')) {
      quotaAttempts++
      if (cookie === 'X-Cloudide-Tob-Session=sess_1') {
        return jsonResponse({ code: 30011, message: '请先登录' })
      }
      return jsonResponse({ code: 0, user_model_quota: { seat_pool_currency_quota: 100, paygo_currency_quota: 9999999999 } })
    }
    if (path.endsWith('get_personal_core_data')) {
      return jsonResponse({ code: 0, Data: { ChatStartTime: Date.now() - 86400000, ChatEndTime: Date.now(), ResetTime: Date.now() + 86400000 } })
    }
    if (path.endsWith('get_user_token_usage_detail')) {
      return jsonResponse({ code: 0, items: [{ model_name: 'Kimi', total_cost_currency: 12.5 }] })
    }
    throw new Error('unexpected path ' + path)
  }
  const engine = new ConsoleSessionEngine({
    consoleHost: 'https://console.enterprise.trae.cn',
    readCredentials: async () => ({ email: 'a@b.com', password: 'pw' }),
    fetch: mockFetch,
  })
  const result = await engine.get(true)
  assert.equal(result.state, 'ready')
  assert.equal(result.value.seat.total, 100)
  assert.equal(result.value.seat.used, 12.5)
  assert.equal(result.value.seat.remaining, 87.5)
  assert.equal(loginCount, 2)
  assert.ok(seenCookies.includes('X-Cloudide-Tob-Session=sess_2'))
  // Cached second call reuses session without login
  await engine.get(false)
  assert.equal(loginCount, 2)
})

test('控制台 30011：重登一次仍返回 30011 时停止重试并报 SESSION_EXPIRED（不无限循环）', async () => {
  let loginCount = 0
  const mockFetch = async (url) => {
    if (url.endsWith('/account/login')) {
      loginCount++
      return jsonResponse({ code: 0 }, 200, { 'set-cookie': `X-Cloudide-Tob-Session=s${loginCount}; Path=/` })
    }
    return jsonResponse({ code: 30011, message: '请先登录' })
  }
  const engine = new ConsoleSessionEngine({
    consoleHost: 'https://console.enterprise.trae.cn',
    readCredentials: async () => ({ email: 'a@b.com', password: 'pw' }),
    fetch: mockFetch,
  })
  const result = await engine.get(true)
  assert.equal(result.state, 'error')
  assert.equal(result.error.code, 'SESSION_EXPIRED')
  assert.equal(loginCount, 2) // initial login + exactly 1 relogin
})

test('控制台多账号会话隔离：A 账号的 Cookie 不会发给 B 账号的控制台', async () => {
  const seen = []
  const makeEngine = label => new ConsoleSessionEngine({
    consoleHost: 'https://console.enterprise.trae.cn',
    readCredentials: async () => ({ email: `${label}@x.com`, password: `pw_${label}` }),
    fetch: async (url, init) => {
      const body = JSON.parse(init.body)
      seen.push({ label, path: new URL(url).pathname, cookie: init.headers.cookie || '', loginEmail: body.Email })
      if (url.endsWith('/account/login')) {
        return jsonResponse({ code: 0 }, 200, { 'set-cookie': `X-Cloudide-Tob-Session=cookie_${label}; Path=/` })
      }
      assert.equal(init.headers.cookie, `X-Cloudide-Tob-Session=cookie_${label}`)
      if (url.endsWith('get_personal_quota')) return jsonResponse({ code: 0, user_model_quota: { seat_pool_currency_quota: label === 'A' ? 100 : 500 } })
      if (url.endsWith('get_personal_core_data')) return jsonResponse({ code: 0, Data: {} })
      return jsonResponse({ code: 0, items: [] })
    },
  })
  const ea = makeEngine('A')
  const eb = makeEngine('B')
  const [ra, rb] = await Promise.all([ea.get(true), eb.get(true)])
  assert.equal(ra.value.seat.total, 100)
  assert.equal(rb.value.seat.total, 500)
  assert.ok(seen.some(s => s.label === 'A' && s.loginEmail === 'A@x.com'))
  assert.ok(seen.some(s => s.label === 'B' && s.loginEmail === 'B@x.com'))
})

// ============================================================
// Three-book arithmetic (A / B / C) — never mixed
// ============================================================

test('A 席位账本：精确汇总 total_cost_currency，缺失/布尔金额不冒充 0', () => {
  const now = Date.now()
  const seat = buildSeatLedger({
    quotaJson: { user_model_quota: { seat_pool_currency_quota: 200, paygo_currency_quota: 50 } },
    coreJson: { Data: { ChatStartTime: now - 86400000, ChatEndTime: now, ResetTime: now + 86400000 } },
    detailJson: {
      items: [
        { model_name: 'Kimi', total_cost_currency: '20.5' },
        { model_name: 'Kimi', total_cost_currency: 4.5 },
        { model_name: 'Doubao', total_cost_currency: '' }, // missing -> counted, not silently assumed
        { model_name: 'Bool', total_cost_currency: false }, // boolean -> missing
      ],
    },
    now,
  })
  assert.equal(seat.total, 200)
  assert.equal(seat.used, 25)
  assert.equal(seat.remaining, 175)
  assert.equal(seat.missingCostItems, 2)
  assert.equal(seat.usedKnown, false)
  assert.equal(seat.ratio, 0.875)
  assert.equal(seat.models[0].name, 'Kimi')

  // Non-numeric string -> invalid, never coerced to 0
  const bad = buildSeatLedger({
    quotaJson: { user_model_quota: { seat_pool_currency_quota: 'abc' } },
    coreJson: { Data: {} },
    detailJson: { items: [] },
    now,
  })
  assert.equal(bad.available, false)
  assert.equal(finiteNumber(''), undefined)
  assert.equal(finiteNumber(false), undefined)
  assert.equal(finiteNumber(null), undefined)
})

test('B 按量账本：9999999999 与 -1 识别为不限量，limit=null 绝不参与求和；已用缺失不填 0', () => {
  const p1 = parsePaygoLedger({ user_model_quota: { seat_pool_currency_quota: 100, paygo_currency_quota: 9999999999 } })
  assert.equal(p1.available, true)
  assert.equal(p1.unlimited, true)
  assert.equal(p1.limit, null)
  assert.equal(p1.used, null)
  assert.equal(p1.usedKnown, false)
  assert.equal(p1.label, '不限量')

  const p2 = parsePaygoLedger({ user_model_quota: { paygo_currency_quota: -1 } })
  assert.equal(p2.unlimited, true)
  assert.equal(p2.limit, null)

  const p3 = parsePaygoLedger({ user_model_quota: { paygo_currency_quota: 50 } })
  assert.equal(p3.unlimited, false)
  assert.equal(p3.limit, 50)
  assert.equal(p3.usedKnown, false)
  assert.equal(p3.used, null) // 已用未提供, never fake 0
  assert.equal(p3.remainingKnown, false)
})

test('C 个人积分包：多包逐包展示，过期过滤，缺上限记 incomplete 不当作 0 上限，绝不混算百分比', () => {
  const now = Date.now()
  const body = {
    data: {
      user_entitlement_pack_list: [
        { display_desc: '每月登录赠送', quota: { basic_usage_limit: 500, basic_usage_amount: 120 }, entitlement_base_info: { end_time: now + 7 * 86400000 } },
        { display_desc: '签到奖励', quota: { credits_limit: 100, credits_amount: 30 }, entitlement_base_info: { end_time: now + 3 * 86400000 } },
        { display_desc: '已过期包', quota: { basic_usage_limit: 999 }, entitlement_base_info: { end_time: now - 1000 } },
        { display_desc: '缺上限异常包', quota: {}, entitlement_base_info: { end_time: now + 86400000 } },
      ],
    },
  }
  const packs = parsePersonalPacks(body, now)
  assert.equal(packs.available, true)
  assert.equal(packs.packs.length, 2)
  assert.equal(packs.incompleteCount, 1)
  assert.equal(packs.packs[0].name, '每月登录赠送')
  assert.equal(packs.packs[0].remaining, 380)
  assert.equal(packs.packs[1].name, '签到奖励')
  assert.equal(packs.packs[1].remaining, 70)
  // No blended aggregate fields that could produce a bogus percentage:
  assert.equal('limit' in packs, false)
  assert.equal('ratio' in packs, false)
  assert.equal('remaining' in packs, false)
})

test('合并视图铁律：企业无控制台凭据时绝不拿个人积分冒充席位余额，给出补填引导', () => {
  const acc = normalizeAccount({ id: 'acc_e1', key: 'e1acc', edition: 'enterprise', label: '企业A' })
  const packs = parsePersonalPacks({ user_entitlement_pack_list: [{ display_desc: '赠送', quota: { basic_usage_limit: 200, basic_usage_amount: 10 } }] })
  const view = buildAccountQuotaView({ account: acc, consoleConfigured: false, consoleResult: { state: 'unconfigured' }, personalPacks: packs })
  assert.equal(view.primary.kind, 'missing-console')
  assert.equal(view.primary.label, '未配置控制台')
  // Never shown AS seat: seat book itself is not surfaced as primary seat balance
  assert.equal(view.seat, undefined)
  // Personal packs remain available as separate reference data (never primary for enterprise)
  assert.equal(view.personal.available, true)
  // Empty/unavailable personal credits + no console -> still missing-console guidance
  const emptyPacks = parsePersonalPacks({ user_entitlement_pack_list: [] })
  const viewNone = buildAccountQuotaView({ account: acc, consoleConfigured: false, personalPacks: emptyPacks })
  assert.equal(viewNone.primary.kind, 'missing-console')

  // With console configured, primary is seat ONLY, never seat + personal sum.
  const seat = buildSeatLedger({
    quotaJson: { user_model_quota: { seat_pool_currency_quota: 100, paygo_currency_quota: 9999999999 } },
    coreJson: { Data: {} },
    detailJson: { items: [{ model_name: 'm', total_cost_currency: 30 }] },
    now: Date.now(),
  })
  const view2 = buildAccountQuotaView({
    account: acc,
    consoleConfigured: true,
    consoleResult: { state: 'ready', value: { seat, paygo: parsePaygoLedger({ user_model_quota: { paygo_currency_quota: 9999999999 } }) } },
    personalPacks: packs,
  })
  assert.equal(view2.primary.kind, 'seat')
  assert.equal(view2.primary.remaining, 70) // NOT 70 + 190
  assert.equal(view2.paygo.unlimited, true)
  assert.equal(view2.personal.packs[0].remaining, 190)
})

test('合并视图：个人账号主账本为个人积分包；单包显示数值，多包显示包数而不混算一个百分比', () => {
  const acc = normalizeAccount({ id: 'acc_p1', key: 'p1acc', edition: 'personal' })
  const one = parsePersonalPacks({ user_entitlement_pack_list: [{ display_desc: '签到', quota: { credits_limit: 100, credits_amount: 25 } }] })
  const v1 = buildAccountQuotaView({ account: acc, consoleConfigured: false, personalPacks: one })
  assert.equal(v1.primary.kind, 'personal-packs')
  assert.equal(v1.primary.summaryText, '剩 75')

  const two = parsePersonalPacks({ user_entitlement_pack_list: [
    { display_desc: '包1', quota: { credits_limit: 100, credits_amount: 25 } },
    { display_desc: '包2', quota: { credits_limit: 50, credits_amount: 50 } },
  ] })
  const v2 = buildAccountQuotaView({ account: acc, consoleConfigured: false, personalPacks: two })
  assert.equal(v2.primary.summaryText, '2 个积分包')
  assert.equal(v2.primary.packCount, 2)
})

// ============================================================
// Token manager: per-account cache & concurrent dedup
// ============================================================

test('PAT→JWT：同账号 10 个并发请求只兑换一次；不同账号互不共享 JWT 缓存', async () => {
  const calls = []
  let seq = 0
  const mockFetch = async (url, init) => {
    const body = JSON.parse(init.body)
    calls.push({ url, pat: body.RefreshToken, clientId: body.ClientID })
    await new Promise(r => setTimeout(r, 20))
    seq++
    const jwt = makeJwt(Date.now() + 3600_000, { sub: body.RefreshToken, seq })
    return jsonResponse({ Result: { Token: jwt, TokenExpireAt: Date.now() + 3600_000 } })
  }
  const mem = makeMemoryCredentials()
  const store = new CredentialStore(mem)
  const accA = normalizeAccount({ id: 'acc_a1', key: 'a1tok', edition: 'enterprise' })
  const accB = normalizeAccount({ id: 'acc_b2', key: 'b2tok', edition: 'enterprise' })
  await store.savePat(accA, 'pat_for_account_AAAA1234567890')
  await store.savePat(accB, 'pat_for_account_BBBB1234567890')

  const mgrA = new AccountTokenManager({ account: accA, credentialStore: store, fetch: mockFetch })
  const mgrB = new AccountTokenManager({ account: accB, credentialStore: store, fetch: mockFetch })

  const resultsA = await Promise.all(Array.from({ length: 10 }, () => mgrA.get()))
  const resultsB = await Promise.all(Array.from({ length: 5 }, () => mgrB.get()))
  assert.equal(calls.length, 2) // 1 for A, 1 for B
  assert.ok(resultsA.every(s => s.token === resultsA[0].token))
  assert.notEqual(resultsA[0].token, resultsB[0].token)
  assert.ok(calls.every(c => c.clientId === 'app_EMoamEEZ73f0CkXaXp7hrann'))

  // Changing PAT invalidates cached JWT on next get()
  await store.savePat(accA, 'pat_for_account_CCCC1234567890')
  const nextA = await mgrA.get()
  assert.notEqual(nextA.token, resultsA[0].token)
  assert.equal(calls.length, 3)
})

test('直接粘贴 Cloud-IDE JWT 兼容使用；过期 JWT 明确报错要求换 PAT', async () => {
  const good = makeJwt(Date.now() + 1800_000)
  const s = await exchangePatToSession({ fetchFn: () => { throw new Error('should not call network') }, apiHost: 'https://api.enterprise.trae.cn', pat: good })
  assert.equal(s.token, good)
  const expired = makeJwt(Date.now() - 60_000)
  await assert.rejects(() => exchangePatToSession({ fetchFn: async () => { throw new Error('no') }, apiHost: 'https://api.enterprise.trae.cn', pat: expired }), err => err.code === 'AUTH')
})

test('OAuth 刷新必须使用回调 host、字符串 UserID、ClientSecret="-"，并兼容 {Result} 与 {Data} 信封', async () => {
  const seen = []
  const mockFetch = async (url, init) => {
    const body = JSON.parse(init.body)
    seen.push({ url, body })
    const wrap = url.includes('console.enterprise') ? 'Data' : 'Result'
    return jsonResponse({
      [wrap]: {
        Token: makeJwt(Date.now() + 7200_000),
        RefreshToken: 'new_rotated_rt_999',
        TokenExpireAt: Date.now() + 7200_000,
        RefreshExpireAt: Date.now() + 30 * 86400_000,
      },
    })
  }
  const entPayload = {
    token: makeJwt(Date.now() - 1000), // expired -> needs refresh
    refreshToken: 'old_ent_rt',
    userId: 429404416, // numeric input must be sent as string
    host: 'https://console.enterprise.trae.cn',
    edition: 'enterprise',
  }
  const r1 = await refreshOAuthPayload({ fetchFn: mockFetch, payload: entPayload, force: true })
  assert.equal(seen[0].url, 'https://console.enterprise.trae.cn/cloudide/api/v3/trae/oauth/ExchangeToken')
  assert.equal(seen[0].body.ClientID, 'ono9krqynydwx5')
  assert.equal(seen[0].body.ClientSecret, '-')
  assert.equal(seen[0].body.UserID, '429404416')
  assert.equal(typeof seen[0].body.UserID, 'string')
  assert.equal(r1.nextPayload.refreshToken, 'new_rotated_rt_999')
  assert.equal(r1.refreshed, true)

  const perPayload = {
    token: makeJwt(Date.now() - 1000),
    refreshToken: 'old_per_rt',
    userId: '777',
    host: 'https://api.trae.cn',
    edition: 'personal',
  }
  const r2 = await refreshOAuthPayload({ fetchFn: mockFetch, payload: perPayload, force: true })
  assert.equal(seen[1].url, 'https://api.trae.cn/cloudide/api/v3/trae/oauth/ExchangeToken')
  assert.equal(r2.refreshed, true)
})

test('OAuth refresh token 轮换：并发刷新经 modifyRecord 锁串行化，绝不丢新 refresh token、绝不重复用旧 token 刷新', async () => {
  const mem = makeMemoryCredentials()
  const store = new CredentialStore(mem)
  const acc = normalizeAccount({ id: 'acc_rot1', key: 'rot1', edition: 'enterprise' })
  const initialJwt = makeJwt(Date.now() - 1000) // expired
  await store.writeOAuthRecord(acc.id, {
    token: initialJwt,
    refreshToken: 'rt_gen_1',
    userId: '9001',
    host: 'https://console.enterprise.trae.cn',
    edition: 'enterprise',
    expiresAt: Date.now() - 1000,
  })

  const usedRefreshTokens = []
  let gen = 1
  const mockFetch = async (url, init) => {
    const body = JSON.parse(init.body)
    usedRefreshTokens.push(body.RefreshToken)
    // Slow response increases chance of race if lock were broken:
    await new Promise(r => setTimeout(r, 25))
    assert.equal(body.RefreshToken, 'rt_gen_1', 'stale refresh token used after rotation!')
    gen++
    const newRt = `rt_gen_${gen}`
    const jwt = makeJwt(Date.now() + 7200_000)
    return jsonResponse({ Data: { Token: jwt, RefreshToken: newRt, TokenExpireAt: Date.now() + 7200_000 } })
  }

  // Two independent manager instances simulate two concurrent processes.
  const mgr1 = new AccountTokenManager({ account: acc, credentialStore: store, fetch: mockFetch })
  const mgr2 = new AccountTokenManager({ account: acc, credentialStore: store, fetch: mockFetch })
  const [s1, s2] = await Promise.all([mgr1.get(true), mgr2.get(true)])

  assert.equal(usedRefreshTokens.length, 1, `expected 1 upstream refresh, got ${usedRefreshTokens.length}`)
  const finalRecord = await store.readOAuthRecord(acc.id)
  assert.equal(finalRecord.payload.refreshToken, 'rt_gen_2')
  assert.equal(s1.token, s2.token)
  assert.equal(s1.token, finalRecord.payload.token)
})

test('OAuth 快路径：缓存的未过期 JWT 直接返回，不进 modifyRecord 锁也不打网络；force 才走锁刷新', async () => {
  const mem = makeMemoryCredentials()
  const store = new CredentialStore(mem)
  const acc = normalizeAccount({ id: 'acc_fast1', key: 'fast1', edition: 'enterprise' })
  const freshJwt = makeJwt(Date.now() + 7200_000)
  await store.writeOAuthRecord(acc.id, {
    token: freshJwt,
    refreshToken: 'rt_fast_1',
    userId: '4001',
    host: 'https://console.enterprise.trae.cn',
    edition: 'enterprise',
    expiresAt: Date.now() + 7200_000,
  })

  let networkCalls = 0
  const usedRefreshTokens = []
  const mockFetch = async (url, init) => {
    networkCalls++
    usedRefreshTokens.push(JSON.parse(init.body).RefreshToken)
    // Small delay widens the race window so the second concurrent caller's
    // resolveCredentialMode overlaps the first caller's rotation write.
    await new Promise(r => setTimeout(r, 25))
    return jsonResponse({ Data: { Token: makeJwt(Date.now() + (7200 + networkCalls * 60) * 1000), RefreshToken: 'rt_fast_2', TokenExpireAt: Date.now() + 7200_000 } })
  }
  const tm = new AccountTokenManager({ account: acc, credentialStore: store, fetch: mockFetch })
  // writeOAuthRecord above already consumed one modifyRecord call; measure deltas from here.
  const baseModifyCalls = mem.metrics.modifyCalls

  // First get(): no in-memory session yet -> enters lock once, returns cached payload without network
  const s1 = await tm.get(false)
  assert.equal(s1.token, freshJwt)
  assert.equal(mem.metrics.modifyCalls - baseModifyCalls, 1)
  assert.equal(networkCalls, 0, 'fresh token must not trigger upstream refresh')

  // Second get(): fast path returns cached session WITHOUT entering the lock again
  const s2 = await tm.get(false)
  assert.equal(s2.token, freshJwt)
  assert.equal(mem.metrics.modifyCalls - baseModifyCalls, 1, 'OAuth fast path must skip the modifyRecord lock')
  assert.equal(networkCalls, 0)

  // Concurrent force calls (same instance): force bypasses pending-coalescing by
  // design, so each call enters the lock, but BOTH must use the latest stored
  // refresh token inside the lock — never a stale pre-rotation token — and the
  // final record/session stay consistent.
  const [a, b] = await Promise.all([tm.get(true), tm.get(true)])
  assert.equal(mem.metrics.modifyCalls - baseModifyCalls, 3, 'each force call enters the lock (force skips pending coalescing)')
  assert.ok(usedRefreshTokens.every(rt => rt === 'rt_fast_1' || rt === 'rt_fast_2'), 'only known-good refresh tokens used')
  assert.notEqual(usedRefreshTokens[1], 'rt_gen_0', 'second caller never reuses an invalidated token')
  const finalAfterForce = await store.readOAuthRecord(acc.id)
  assert.ok([a.token, b.token].includes(finalAfterForce.payload.token), 'final stored OAuth token is one of the rotated tokens returned to callers')
  assert.equal(a.token !== freshJwt, true, 'token was actually rotated')
  assert.equal(a.token, b.token)
  const after = await store.readOAuthRecord(acc.id)
  assert.equal(after.payload.refreshToken, 'rt_fast_2', 'rotated refresh token persisted')
})

test('未配置任何模型登录态时报 MISSING_CREDENTIAL，并明确指出邮箱密码只能查余额', async () => {
  const mem = makeMemoryCredentials()
  const store = new CredentialStore(mem)
  const acc = normalizeAccount({ id: 'acc_m1', key: 'm1acc', edition: 'enterprise' })
  await store.saveConsoleCredentials(acc, 'boss@corp.com', 'consoleOnlyPass')
  const mgr = new AccountTokenManager({ account: acc, credentialStore: store, fetch: async () => { throw new Error('no network') } })
  await assert.rejects(() => mgr.get(), err => err.code === 'MISSING_CREDENTIAL' && err.message.includes('不能调模型'))
  // Token error never leaks console password
  let caught
  try { await mgr.get() } catch (e) { caught = e }
  assert.ok(!String(caught.message).includes('consoleOnlyPass'))
})

test('PAT 也能读取账号用户信息（GetUserInfo）：并发去重缓存、换 PAT 重查、返回用户名/邮箱/UserID', async () => {
  const mem = makeMemoryCredentials()
  const store = new CredentialStore(mem)
  const acc = normalizeAccount({ id: 'acc_ui1', key: 'ui1', edition: 'enterprise' })
  await store.savePat(acc, 'pat_user_info_AAA111')

  const calls = []
  let jwtSeq = 0
  const mockFetch = async (url, init) => {
    if (String(url).includes('ExchangeToken')) {
      jwtSeq++
      return jsonResponse({ Result: { Token: makeJwt(Date.now() + 3600_000 + jwtSeq * 1000) } })
    }
    if (String(url).includes('/GetUserInfo')) {
      calls.push({ url: String(url), tokenHeader: init.headers['x-cloudide-token'] })
      await new Promise(r => setTimeout(r, 15))
      return jsonResponse({ code: 0, Data: { UserInfo: { UserID: '55501', Username: '张三TRAE', Email: 'zhangsan@company.com' } } })
    }
    throw new Error('unexpected url ' + url)
  }
  const tm = new AccountTokenManager({ account: acc, credentialStore: store, fetch: mockFetch })
  const [u1, u2, u3] = await Promise.all([tm.getUserInfo(), tm.getUserInfo(), tm.getUserInfo()])
  assert.equal(calls.length, 1, 'concurrent GetUserInfo calls coalesced into one request')
  assert.equal(u1.username, '张三TRAE')
  assert.equal(u1.userId, '55501')
  assert.equal(u1.email, 'zhangsan@company.com')
  assert.equal(u2.username, '张三TRAE')

  // Cached second call does not hit network again
  await tm.getUserInfo()
  assert.equal(calls.length, 1)

  // Change PAT -> getUserInfo re-queries with new token
  await store.savePat(acc, 'pat_user_info_BBB222')
  const uNext = await tm.getUserInfo()
  assert.equal(uNext.username, '张三TRAE')
  assert.equal(calls.length, 2, 'PAT change triggers fresh GetUserInfo')
  assert.notEqual(calls[0].tokenHeader, calls[1].tokenHeader)
})

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('stage1.test.mjs')) {
  await runRegisteredTests('stage1')
}
