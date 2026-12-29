/**
 * Stage 2 + Stage 3 offline tests — single-process runner:
 *   node test/stage2.test.mjs
 * Covers:
 *  - Enterprise & personal catalog parsing / internal-model filtering
 *  - llm_raw_chat & llm_utils_chat request bodies, SSE parsing, tool calls
 *  - listModels returns ONLY user-checked enabledModelIds
 *  - Dynamic provider route registration/disposal per account (`trae-multi-<key>`)
 *  - Host HTTP/state surfaces never leak PATs, passwords, JWTs or cookies
 *  - OAuth loopback callback handling (mock server request, PKCE, host preservation)
 *  - Settings persistence NEVER touches profile cordis.patch.yml
 */

import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, readFile, writeFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { parseCatalogResponse, rawChatHeaders } from '../lib/trae/catalog.js'
import { buildSeatLedger, parsePaygoLedger, buildAccountQuotaView, parsePersonalPacks } from '../lib/console-quota.js'
import { buildRawChatBody, buildUtilsChatBody, AccountTraeAdapter } from '../lib/trae/adapter.js'
import { toTraeTools, traeEvents } from '../lib/trae/wire.js'
import { createTraeMultiHost, STATE_ROUTE, ACTION_ROUTE, SESSION_QUOTA_ROUTE } from '../lib/host.js'
import { SettingsStore } from '../lib/settings-store.js'
import { parseOAuthCallback, OAuthLoginManager } from '../lib/oauth.js'
import { AccountTokenManager } from '../lib/token-auth.js'
import { CredentialStore } from '../lib/credentials.js'
import { normalizeAccount } from '../lib/accounts.js'

const tests = []
function test(name, fn) { tests.push({ name, fn }) }

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers })
}

function makeJwt(expMs, data = {}) {
  const h = Buffer.from('{"alg":"none"}').toString('base64url')
  const p = Buffer.from(JSON.stringify({ exp: Math.floor(expMs / 1000), data })).toString('base64url')
  return `eyJ.${p}.sig1234567890abcdef`
}

function sseResponse(events) {
  const lines = events.map(({ event, data }) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('')
  return new Response(new TextEncoder().encode(lines), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

/** In-memory credentials mock with async mutex for modifyRecord. */
function makeMemCredentials(initialRefs = {}) {
  const refs = new Map(Object.entries(initialRefs))
  const records = new Map()
  const locks = new Map()
  const acquire = key => {
    const prev = locks.get(key) || Promise.resolve()
    let release
    const next = new Promise(r => { release = r })
    locks.set(key, prev.then(() => next))
    return prev.then(() => release)
  }
  return {
    _refs: refs,
    _records: records,
    async resolve(ref) { return refs.has(ref) ? { value: refs.get(ref), source: 'mem' } : undefined },
    async describe(ref) { return refs.has(ref) ? { configured: true, source: 'mem', writable: true } : { configured: false, writable: true } },
    async set(ref, value) { if (!value) throw new Error('empty'); refs.set(ref, value) },
    async unset(ref) { refs.delete(ref) },
    async readRecord(key) { return records.has(key) ? structuredClone(records.get(key)) : undefined },
    async modifyRecord(key, mutate) {
      const release = await acquire(key)
      try {
        const next = await mutate(records.has(key) ? structuredClone(records.get(key)) : undefined)
        if (next !== undefined) records.set(key, structuredClone(next))
        return records.get(key)
      } finally { release() }
    },
    async deleteRecord(key) { records.delete(key) },
  }
}

/** Mock Cordis ctx implementing the surface our host touches. */
function makeMockCtx({ credentials, fetchRoutes, initialAccounts } = {}) {
  const handlers = new Map() // event -> fn[]
  const effects = []
  const injections = []
  const adaptersMap = new Map()
  const emitted = []

  const ctx = {
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    get(service) {
      if (service === 'credentials') return credentials
      if (service === 'llm') return ctx.llm
      return undefined
    },
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(fn)
    },
    emit(event, ...args) {
      emitted.push({ event, args })
      for (const fn of handlers.get(event) || []) fn(...args)
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') effects.push(cleanup)
      return cleanup
    },
    inject(services, fn) {
      injections.push(services)
      const child = { connection: { fetch: { register: route => {
        fetchRoutes.set(route.path, route)
        return async () => { fetchRoutes.delete(route.path) }
      } } } }
      fn(child)
    },
    llm: {
      registerAdapter(providers, adapter) {
        // Strict parity with DSH `LlmRuntime.prepareRoutes`: calls these unconditionally
        for (const p of providers) {
          const info = adapter.providerInfo(p)
          if (!info || info.id !== p || typeof info.name !== 'string' || !info.name) throw new Error('invalid providerInfo')
          adapter.providerRetryPolicy(p)
        }
        if (typeof adapter.prepareCall !== 'function' || typeof adapter.imageRequestPricing !== 'function') {
          throw new Error('adapter missing LlmAdapter methods')
        }
        for (const p of providers) {
          if (adaptersMap.has(p)) {
            const err = new Error(`duplicate adapter ${p}`)
            err.code = 'DUPLICATE_ADAPTER'
            throw err
          }
        }
        for (const p of providers) adaptersMap.set(p, adapter)
        let disposed = false
        const handle = () => {
          if (disposed) return
          disposed = true
          for (const p of [...adaptersMap.keys()]) if (adaptersMap.get(p) === adapter) adaptersMap.delete(p)
        }
        handle.replace = next => {
          if (disposed) throw new Error('disposed')
          for (const [k, v] of adaptersMap) if (v === adapter) adaptersMap.delete(k)
          for (const p of next) adaptersMap.set(p, adapter)
        }
        return handle
      },
      listProviders() {
        return [...adaptersMap.keys()]
      },
      listModels: async provider => adaptersMap.get(provider).listModels(provider),
    },
  }
  return { ctx, adaptersMap, emitted, effects, injections }
}

// ============================================================
// Catalog parsing & internal model filtering
// ============================================================

test('目录过滤：剔除内部 summary/fast_apply/title_generation/custom_model/*-auto/不可见模型，保留真实聊天模型', () => {
  const payload = {
    function_configs: [
      {
        function: 'chat',
        config_info_list: [
          { config_name: 'kimi-k3', display_config: { display_name: 'Kimi-K3', multimodal: true, max_mode: true }, usage: 'chat_completion', context_window_tokens: { dev: 200000, max: 1000000 }, model_detail_list: [{ model_name: 'kimi-k3__dev', max_tokens: 32000 }, { model_name: 'kimi-k3__max', prompt_max_tokens: 1000000 }], reasoning_effort_config: { support_thinking: true, options: ['light', 'high', 'extra_high'], default_level: 'high' } },
          { config_name: 'summary', usage: 'summary', model_detail_list: [{ model_name: 'sum__dev' }] },
          { config_name: 'fast_apply_internal', usage: 'fast_apply', model_detail_list: [{ model_name: 'fa__dev' }] },
          { config_name: 'title_generation', model_detail_list: [{ model_name: 't__dev' }] },
          { config_name: 'glm-auto', model_detail_list: [{ model_name: 'glm-auto__dev' }] },
          { config_name: 'custom_model_123', usage: 'custom_model', model_detail_list: [{ model_name: 'c__dev' }] },
          { config_name: 'invisible-model', is_invisible_to_user: true, model_detail_list: [{ model_name: 'i__dev' }] },
          { config_name: 'off-model', config_switch: false, model_detail_list: [{ model_name: 'o__dev' }] },
          { config_name: 'doubao-2.1', display_config: { display_name: 'Doubao 2.1' }, model_detail_list: [{ model_name: 'Doubao_2_1__dev' }] },
        ],
      },
    ],
  }
  const models = parseCatalogResponse(payload, { channel: 'llm_raw_chat', function: 'chat' })
  assert.deepEqual(models.map(m => m.id).sort(), ['Doubao 2.1', 'Kimi-K3'])
  const kimi = models.find(m => m.id === 'Kimi-K3')
  assert.equal(kimi.maxMode, true)
  assert.equal(kimi.contextWindow, 1000000)
  assert.equal(kimi.key, 'kimi-k3__max')
  assert.deepEqual(kimi.efforts, ['light', 'high', 'extra_high'])
  assert.equal(kimi.multimodal, true)
})

test('目录解析兼容顶层 `config_info_list` 与 `data` 包裹信封（get_detail_param）', () => {
  const topLevel = parseCatalogResponse({
    config_info_list: [
      { config_name: 'Doubao-Seed-2.1-turbo', usage: 'chat_completion', display_config: { display_name: 'Doubao-Seed-2.1-turbo', multimodal: true }, model_detail_list: [{ model_name: 'Doubao-Seed-2.1-turbo__dev', max_tokens: 16384 }] },
    ],
  }, { channel: 'llm_utils_chat', function: 'chat_v3' })
  assert.equal(topLevel.length, 1)
  assert.equal(topLevel[0].key, 'Doubao-Seed-2.1-turbo__dev')
  assert.equal(topLevel[0].wireFunction, 'chat_v3')
  assert.equal(topLevel[0].outputTokens, 16384)
})

// ============================================================
// Request bodies & SSE protocol
// ============================================================

test('llm_raw_chat 与 llm_utils_chat 请求体：工具 parameters 必须是 JSON 字符串，llm_utils_chat 必带 session_id', () => {
  const tools = toTraeTools([{ name: 'get_weather', description: 'weather', parameters: { type: 'object', properties: { city: { type: 'string', required: true } } } }])
  assert.equal(typeof tools[0].function.parameters, 'string')
  const parsedParams = JSON.parse(tools[0].function.parameters)
  assert.deepEqual(parsedParams.required, ['city'])

  const route = { configName: 'kimi-k3', key: 'kimi-k3__dev', wireFunction: 'chat', contextWindow: 200000 }
  const rawBody = buildRawChatBody(route, 'high', 'sess-1', [], tools)
  assert.equal(rawBody.session_id, 'sess-1')
  assert.equal(rawBody.model_name, 'kimi-k3__dev')
  assert.equal(rawBody.reasoning_effort_level, 'high')

  const utilBody = buildUtilsChatBody({ ...route, wireFunction: 'chat_v3' }, 'high', 'sess-2', [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], tools)
  assert.equal(utilBody.function, 'chat_v3')
  assert.equal(utilBody.stream, true)
  assert.equal(utilBody.model, 'kimi-k3__dev')
  assert.equal(utilBody.session_id, 'sess-2')
  assert.equal(typeof utilBody.tools[0].function.parameters, 'string')
  assert.equal(utilBody.reasoning_effort, 'high')
})

test('企业 llm_raw_chat 流式解析：正文 + reasoning + 原生 tool_calls 分片 + usage + finish(tool-calls)', async () => {
  const mem = makeMemCredentials()
  const credStore = new CredentialStore(mem)
  const acc = normalizeAccount({
    id: 'acc_ent1', key: 'ent1', edition: 'enterprise', label: '张三',
    enabledModelIds: ['Kimi-Test'], catalogInitialized: true,
    catalogModels: [{ id: 'Kimi-Test', name: 'Kimi-Test', configName: 'kimi-test', key: 'kimi-test__dev', contextWindow: 200000, efforts: ['high'], defaultEffort: 'high', channel: 'llm_raw_chat', catalogHost: 'https://api.enterprise.trae.cn' }],
  })
  await credStore.savePat(acc, 'pat_ent_secret_1234567890abcdef')

  const requests = []
  const mockFetch = async (url, init) => {
    if (url.includes('ExchangeToken')) {
      return jsonResponse({ Result: { Token: makeJwt(Date.now() + 3600_000), TokenExpireAt: Date.now() + 3600_000 } })
    }
    requests.push({ url, init, body: JSON.parse(init.body) })
    return sseResponse([
      { event: 'output', data: { reasoning_content: '思考中…' } },
      { event: 'output', data: { response: '好的，' } },
      { event: 'output', data: { response: '我查一下天气' } },
      { event: 'output', data: { tool_calls: [{ index: 0, id: 'call_1', function_call: { name: 'get_weather', arguments: '{"city":' } }] } },
      { event: 'output', data: { tool_calls: [{ index: 0, function_call: { arguments: '"北京"}' } }] } },
      { event: 'token_usage', data: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 } },
      { event: 'done', data: { finish_reason: 'tool_calls' } },
    ])
  }

  const tm = new AccountTokenManager({ account: acc, credentialStore: credStore, fetch: mockFetch })
  const adapter = new AccountTraeAdapter({ accountId: acc.id, getAccount: () => acc, tokenManager: tm, fetch: mockFetch })

  const models = await adapter.listModels('trae-multi-ent1')
  assert.equal(models.length, 1)
  assert.equal(models[0].provider, 'trae-multi-ent1')

  const prep = await adapter.prepareCall('trae-multi-ent1', 'Kimi-Test')
  assert.equal(prep.model.id, 'Kimi-Test')
  const streamIterable = prep.stream({ provider: 'trae-multi-ent1', model: 'Kimi-Test', reasoningEffort: 'high', messages: [{ role: 'user', content: [{ type: 'text', text: '北京天气' }] }], tools: [{ name: 'get_weather', description: 'w', parameters: { type: 'object' } }], sessionId: 'session-xyz' })
  // Contract: stream() returns an AsyncIterable synchronously, NOT a Promise.
  assert.equal(typeof streamIterable?.then, 'undefined', 'stream must return AsyncIterable synchronously, not Promise')
  assert.equal(typeof streamIterable[Symbol.asyncIterator], 'function')

  const chunks = []
  for await (const c of streamIterable) chunks.push(c)

  assert.equal(requests.length, 1)
  assert.ok(requests[0].url === 'https://api.enterprise.trae.cn/api/ide/v2/llm_raw_chat')
  assert.ok(requests[0].init.headers.authorization.startsWith('Cloud-IDE-JWT eyJ'))
  assert.equal(requests[0].body.reasoning_effort_level, 'high')
  // Conversation id is deterministic per (accountId, sessionId, modelKey, effort)
  assert.ok(requests[0].body.session_id.length > 10)

  const textDeltas = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
  assert.equal(textDeltas, '好的，我查一下天气')
  const reasoningDeltas = chunks.filter(c => c.type === 'reasoning-delta').map(c => c.text).join('')
  assert.equal(reasoningDeltas, '思考中…')
  const argDeltas = chunks.filter(c => c.type === 'tool-call-delta').map(c => c.argumentsDelta).join('')
  assert.equal(argDeltas, '{"city":"北京"}')
  const finish = chunks.at(-1)
  assert.equal(finish.type, 'finish')
  assert.equal(finish.reason.kind, 'tool-calls')
  const toolEnd = chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call')
  assert.equal(toolEnd.block.arguments, '{"city":"北京"}')
  assert.equal(toolEnd.block.name, 'get_weather')
  const usage = chunks.find(c => c.type === 'usage')
  assert.ok(usage)
})

test('个人/租户 llm_utils_chat 流式解析：content 增量、partial_arguments、累计快照去重、强制带 session_id', async () => {
  const mem = makeMemCredentials()
  const credStore = new CredentialStore(mem)
  const acc = normalizeAccount({
    id: 'acc_per1', key: 'per1', edition: 'personal', label: '个人号',
    enabledModelIds: ['GLM'], catalogInitialized: true,
    catalogModels: [{ id: 'GLM', name: 'GLM', configName: 'glm-5.3', key: 'glm-5.3__dev', contextWindow: 200000, efforts: [], wireFunction: 'chat_v3', channel: 'llm_utils_chat', catalogHost: 'https://trae-api-cn.mchost.guru' }],
  })
  await credStore.savePat(acc, 'personal_pat_secret_9876543210')

  let capturedBody
  const mockFetch = async (url, init) => {
    if (url.includes('ExchangeToken')) return jsonResponse({ Result: { Token: makeJwt(Date.now() + 3600_000) } })
    capturedBody = JSON.parse(init.body)
    return sseResponse([
      { event: 'metadata', data: { trace_id: 't1' } },
      { event: 'output', data: { content: '个人版' } },
      { event: 'output', data: { content: '回复' } },
      { event: 'output', data: { tool_calls: [{ index: 0, id: 'tc1', function_call: { name: 'read_file', partial_arguments: '{"path":"a' } }] } },
      // Cumulative snapshot: starts with previous '{"path":"a' -> only tail 'b.txt"}' should be appended
      { event: 'output', data: { tool_calls: [{ index: 0, function_call: { arguments: '{"path":"ab.txt"}' } }] } },
      { event: 'notify_usage', data: { prompt_tokens: 50, completion_tokens: 10 } },
      { event: 'done', data: { finish_reason: 'tool_calls' } },
    ])
  }

  const tm = new AccountTokenManager({ account: acc, credentialStore: credStore, fetch: mockFetch })
  const adapter = new AccountTraeAdapter({ accountId: acc.id, getAccount: () => acc, tokenManager: tm, fetch: mockFetch })
  // route.channel comes from catalogModels entry; ensure it's used
  const chunks = []
  for await (const c of adapter.stream({ provider: 'trae-multi-per1', model: 'GLM', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], sessionId: '12345' })) {
    chunks.push(c)
  }
  assert.equal(capturedBody.function, 'chat_v3')
  assert.equal(capturedBody.stream, true)
  assert.ok(typeof capturedBody.session_id === 'string' && capturedBody.session_id.length > 0)
  assert.equal(capturedBody.model, 'glm-5.3__dev')
  assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), '个人版回复')
  const args = chunks.filter(c => c.type === 'tool-call-delta').map(c => c.argumentsDelta).join('')
  assert.equal(args, '{"path":"ab.txt"}')
  assert.equal(chunks.at(-1).reason.kind, 'tool-calls')
})

test('401 自动用本账号新 JWT 重试一次，绝不切换到其它账号 PAT', async () => {
  const mem = makeMemCredentials()
  const credStore = new CredentialStore(mem)
  const accA = normalizeAccount({ id: 'acc_401a', key: '401a', edition: 'enterprise', label: 'A', enabledModelIds: ['M'], catalogInitialized: true, catalogModels: [{ id: 'M', configName: 'm', key: 'm__dev', contextWindow: 200000, channel: 'llm_raw_chat' }] })
  const accB = normalizeAccount({ id: 'acc_401b', key: '401b', edition: 'enterprise', label: 'B' })
  await credStore.savePat(accA, 'pat_A_only_1111111111')
  await credStore.savePat(accB, 'pat_B_never_touch_222222222')

  const patsExchanged = []
  let chatCalls = 0
  const mockFetch = async (url, init) => {
    if (url.includes('ExchangeToken')) {
      const body = JSON.parse(init.body)
      patsExchanged.push(body.RefreshToken)
      return jsonResponse({ Result: { Token: makeJwt(Date.now() + 3600_000, { pat: body.RefreshToken }) } })
    }
    chatCalls++
    if (chatCalls === 1) return new Response('unauthorized', { status: 401 })
    return sseResponse([
      { event: 'output', data: { response: 'ok' } },
      { event: 'done', data: { finish_reason: 'stop' } },
    ])
  }
  const tm = new AccountTokenManager({ account: accA, credentialStore: credStore, fetch: mockFetch })
  const adapter = new AccountTraeAdapter({ accountId: accA.id, getAccount: () => accA, tokenManager: tm, fetch: mockFetch })
  const chunks = []
  for await (const c of adapter.stream({ provider: 'trae-multi-401a', model: 'M', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) chunks.push(c)
  assert.equal(chatCalls, 2)
  assert.ok(patsExchanged.every(p => p === 'pat_A_only_1111111111'), 'never exchanged account B PAT')
  assert.equal(chunks.at(-1).reason.kind, 'stop')
})

// ============================================================
// OAuth callback parsing & loopback flow
// ============================================================

test('OAuth 回调解析：userJwt/userInfo JSON、host 参数、authCodeInfo 兜底', () => {
  const userJwt = encodeURIComponent(JSON.stringify({ Token: 'tok1234567890123456', RefreshToken: 'rt_abc', TokenExpireAt: Date.now() + 3600_000 }))
  const userInfo = encodeURIComponent(JSON.stringify({ UserInfo: { UserID: 429404416, Name: '张三', Email: 'zs@corp.cn' } }))
  const search = `?userJwt=${userJwt}&userInfo=${userInfo}&host=${encodeURIComponent('https://console.enterprise.trae.cn')}`
  const parsed = parseOAuthCallback(search)
  assert.equal(parsed.kind, 'credentials')
  assert.equal(parsed.payload.userId, '429404416')
  assert.equal(parsed.payload.username, '张三')
  assert.equal(parsed.payload.host, 'https://console.enterprise.trae.cn')
  const evilHost = parseOAuthCallback(`?userJwt=${userJwt}&userInfo=${userInfo}&host=${encodeURIComponent('https://evil.example.com')}`)
  assert.equal(evilHost.payload.host, undefined, 'non-TRAE callback host must be ignored')
  assert.equal(parsed.payload.refreshToken, 'rt_abc')

  const codeSearch = `?authCodeInfo=${encodeURIComponent(JSON.stringify({ AuthCode: 'AUTH_CODE_XYZ' }))}`
  const c2 = parseOAuthCallback(codeSearch)
  assert.equal(c2.kind, 'authCode')
  assert.equal(c2.code, 'AUTH_CODE_XYZ')
})

test('OAuth 回环登录端到端（本地模拟回调 HTTP 请求）：凭据原子写入 DSH 记录、登录态刷新走回调 host', async () => {
  const mem = makeMemCredentials()
  const credStore = new CredentialStore(mem)
  const refreshHosts = []

  // Mock upstream fetch for token refresh
  const mockUpstreamFetch = async (url, init) => {
    refreshHosts.push(url)
    return jsonResponse({ Data: { Token: makeJwt(Date.now() + 7200_000), RefreshToken: 'rt_new_oauth', TokenExpireAt: Date.now() + 7200_000 } })
  }

  const openedUrls = []
  const oauthMgr = new OAuthLoginManager({
    credentialStore: credStore,
    fetch: mockUpstreamFetch,
    openBrowser: url => { openedUrls.push(url); return true },
    logger: { warn: () => {} },
  })

  const acc = normalizeAccount({ id: 'acc_oauth1', key: 'oa1', edition: 'enterprise', label: '企业OAuth', loginHost: 'https://console.enterprise.trae.cn' })
  let savedPayload
  const result = await oauthMgr.start({ account: acc, onSuccess: p => { savedPayload = p }, forceBrowser: false })
  assert.ok(result.authorizeUrl.startsWith('https://console.enterprise.trae.cn/authorization?'))
  assert.ok(openedUrls.length === 0) // forceBrowser false -> caller opens manually

  const authUrl = new URL(result.authorizeUrl)
  assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256')
  const callbackUrl = authUrl.searchParams.get('auth_callback_url')
  assert.ok(callbackUrl.startsWith('http://127.0.0.1:'))
  assert.ok(new URL(callbackUrl).pathname.startsWith('/authorize/'), 'callback uses a per-flow unguessable path')

  // Security regression: request to the bare /authorize path must be rejected (404) and never persist tokens
  const wrongPath = await fetch(`http://127.0.0.1:${new URL(callbackUrl).port}/authorize?userJwt=${encodeURIComponent(JSON.stringify({ Token: 'forged', RefreshToken: 'forged' }))}`)
  assert.equal(wrongPath.status, 404)

  // Simulate browser redirect with userJwt/userInfo
  const userJwt = encodeURIComponent(JSON.stringify({ Token: makeJwt(Date.now() + 3600_000), RefreshToken: 'rt_initial_oauth', TokenExpireAt: Date.now() + 3600_000 }))
  const userInfo = encodeURIComponent(JSON.stringify({ UserInfo: { UserID: '8888', Name: 'OAuth张三' } }))
  const cb = await fetch(`${callbackUrl}?userJwt=${userJwt}&userInfo=${userInfo}&host=${encodeURIComponent('https://console.enterprise.trae.cn')}`)
  assert.equal(cb.status, 200)
  await new Promise(r => setTimeout(r, 50))

  assert.ok(savedPayload)
  assert.equal(savedPayload.refreshToken, 'rt_initial_oauth')
  assert.equal(savedPayload.userId, '8888')
  assert.equal(savedPayload.host, 'https://console.enterprise.trae.cn')

  const rec = await credStore.readOAuthRecord(acc.id)
  assert.ok(rec, 'OAuth grant record persisted in DSH credentials')
  assert.equal(rec.payload.refreshToken, 'rt_initial_oauth')

  // Now refresh with expired token -> MUST hit console.enterprise.trae.cn (not api.trae.cn) and persist rotated rt
  const tm = new AccountTokenManager({ account: acc, credentialStore: credStore, fetch: mockUpstreamFetch })
  const session = await tm.get(true)
  assert.ok(session.token)
  assert.deepEqual(refreshHosts, ['https://console.enterprise.trae.cn/cloudide/api/v3/trae/oauth/ExchangeToken'])
  const after = await credStore.readOAuthRecord(acc.id)
  assert.equal(after.payload.refreshToken, 'rt_new_oauth')

  oauthMgr.cancel(acc.id)
})

// ============================================================
// Host orchestrator integration (offline, mock fetch & ctx)
// ============================================================

test('Host：按账号动态注册 `trae-multi-<key>` 路由，停用/删除即注销；绝不注册 `trae` 路由', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'dsh-tm-test-'))
  try {
    const settingsFile = join(tmp, 'settings.json')
    const mem = makeMemCredentials({ EXTERNAL_PAT: 'unrelated_external_pat_1234567890' })
    const routes = new Map()
    const { ctx, adaptersMap, emitted, effects } = makeMockCtx({ credentials: mem, fetchRoutes: routes })

    const mockFetch = async (url, init) => {
      if (String(url).includes('ExchangeToken')) return jsonResponse({ Result: { Token: makeJwt(Date.now() + 3600_000), TokenExpireAt: Date.now() + 3600_000 } })
      if (String(url).includes('batch_get_detail_param')) {
        return jsonResponse({
          function_configs: [{
            function: 'chat',
            config_info_list: [
              { config_name: 'kimi-k3', display_config: { display_name: 'Kimi-K3' }, model_detail_list: [{ model_name: 'kimi-k3__dev' }] },
              { config_name: 'glm-5.3', display_config: { display_name: 'GLM-5.3' }, model_detail_list: [{ model_name: 'glm-5.3__dev' }] },
            ],
          }],
        })
      }
      if (String(url).includes('login')) return jsonResponse({ code: 0 }, 200, { 'set-cookie': 'X-Cloudide-Tob-Session=s1; Path=/' })
      if (String(url).includes('get_personal_quota')) return jsonResponse({ code: 0, user_model_quota: { seat_pool_currency_quota: 100, paygo_currency_quota: 9999999999 } })
      if (String(url).includes('get_personal_core_data')) return jsonResponse({ code: 0, Data: { ChatStartTime: Date.now() - 3600_000, ChatEndTime: Date.now() } })
      if (String(url).includes('get_user_token_usage_detail')) return jsonResponse({ code: 0, items: [{ model_name: 'Kimi', total_cost_currency: 10 }] })
      if (String(url).includes('ide_user_ent_usage')) return jsonResponse({ data: { user_entitlement_pack_list: [] } })
      if (String(url).endsWith('llm_raw_chat')) {
        return sseResponse([{ event: 'output', data: { response: '你好' } }, { event: 'done', data: { finish_reason: 'stop' } }])
      }
      throw new Error('unexpected fetch ' + url)
    }

    const host = createTraeMultiHost(ctx, {}, { settingsFilePath: settingsFile, fetch: mockFetch })
    await host.ready
    assert.deepEqual(host.listProviderRoutes(), [])
    assert.equal(adaptersMap.has('trae'), false, 'must NEVER touch `trae` route')

    // 1. Create enterprise account
    const c1 = await host.handleAction('createAccount', { edition: 'enterprise', label: '张三企业' })
    const accountId = c1.accountId
    assert.equal(host.listProviderRoutes().length, 1)
    assert.ok(host.listProviderRoutes()[0].startsWith('trae-multi-'))
    const route1 = host.listProviderRoutes()[0]

    // 2. Save this account's own PAT & verify catalog
    const bp = await host.handleAction('savePat', { accountId, pat: 'own_pat_acc1_1234567890', verify: true })
    assert.equal(bp.verified, true)
    assert.equal(bp.modelCount, 2)
    // First pull auto-checks chat models
    let st = await host.getPublicState()
    let acc1 = st.accounts.find(a => a.id === accountId)
    assert.deepEqual(acc1.enabledModelIds.sort(), ['GLM-5.3', 'Kimi-K3'])

    // 3. User unchecks GLM-5.3 -> listModels ONLY returns checked model
    await host.handleAction('setEnabledModels', { accountId, enabledModelIds: ['Kimi-K3'] })
    const listed = await adaptersMap.get(route1).listModels(route1)
    assert.deepEqual(listed.map(m => m.id), ['Kimi-K3'])
    assert.ok(emitted.some(e => e.event === 'llm/models-updated' && e.args[0] === route1))

    // User unchecks ALL -> listModels returns [] (not forced defaults)
    await host.handleAction('setEnabledModels', { accountId, enabledModelIds: [] })
    assert.deepEqual(await adaptersMap.get(route1).listModels(route1), [])
    await host.handleAction('setEnabledModels', { accountId, enabledModelIds: ['Kimi-K3'] })

    // 4. Stream through that route -> works, uses account PAT
    const streamIt = adaptersMap.get(route1).stream({ provider: route1, model: 'Kimi-K3', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })
    const out = []
    for await (const c of streamIt) out.push(c)
    assert.ok(out.some(c => c.type === 'text-delta' && c.text === '你好'))

    // 5. Add second account, isolate quota
    await host.handleAction('createAccount', { edition: 'enterprise', label: '李四企业' })
    const st2 = await host.getPublicState()
    const acc2 = st2.accounts.find(a => a.id !== accountId)
    await host.handleAction('savePat', { accountId: acc2.id, pat: 'own_pat_acc2_1234567890', verify: false })
    // Save separate console credentials for acc2 only -> refs isolated per account
    await host.handleAction('saveConsole', { accountId: acc2.id, email: 'lisi@corp.cn', password: 'lisiSecretPw' })
    await host.refreshAccountQuota(acc2.id, { force: true })
    await host.refreshAccountQuota(accountId, { force: true })
    st = await host.getPublicState()
    const acc1After = st.accounts.find(a => a.id === accountId)
    const acc2After = st.accounts.find(a => a.id === acc2.id)
    assert.equal(acc1After.credentials.console.configured, false)
    assert.equal(acc1After.quota.primary.kind, 'missing-console') // never fake seat balance!
    assert.equal(acc2After.credentials.console.configured, true)
    assert.equal(acc2After.quota.primary.kind, 'seat')
    assert.equal(acc2After.quota.primary.remaining, 90)
    assert.equal(acc2After.quota.paygo.unlimited, true)
    assert.equal(acc2After.quota.paygo.limit, null)
    // Unrelated external refs NEVER modified or polluted:
    assert.equal(mem._refs.get('EXTERNAL_PAT'), 'unrelated_external_pat_1234567890')
    assert.equal(mem._refs.has('TRAE_CONSOLE_PASSWORD'), false)

    // 6. Disable account -> route disposed immediately
    await host.handleAction('updateAccount', { accountId: acc2.id, patch: { enabled: false } })
    assert.equal(host.listProviderRoutes().includes(providerOfTest(acc2)), false)
    assert.equal(adaptersMap.has(`trae-multi-${acc2.key}`), false)

    // 7. Delete account -> cleans ONLY its own refs, leaves unrelated refs untouched
    await host.handleAction('deleteAccount', { accountId: acc2.id })
    assert.equal(mem._refs.get('EXTERNAL_PAT'), 'unrelated_external_pat_1234567890')
    assert.equal(mem._refs.has(`TRAE_MULTI_${acc1.key.toUpperCase()}_PAT`), true, 'deleting acc2 leaves acc1 refs intact')
    assert.equal(mem._refs.has(`TRAE_MULTI_${acc2.key.toUpperCase()}_CONSOLE_PASSWORD`), false)
    assert.equal(host.listProviderRoutes().length, 1)

    // 8. Session quota resolution for composer readout
    const sq = await host.resolveSessionQuota(route1, 'Kimi-K3')
    assert.equal(sq.belongsToPlugin, true)
    assert.equal(sq.accountId, accountId)
    assert.equal(sq.modelDisabled, false)
    // Foreign provider `trae` -> returns belongsToPlugin: false
    const foreign = await host.resolveSessionQuota('trae', 'Kimi-K3')
    assert.equal(foreign.belongsToPlugin, false)

    // 9. modelDisabled warning flag when user unchecks currently selected model
    await host.handleAction('setEnabledModels', { accountId, enabledModelIds: [] })
    const sq2 = await host.resolveSessionQuota(route1, 'Kimi-K3')
    assert.equal(sq2.modelDisabled, true)

    // 10. Settings persisted to plugin's own JSON file (no cordis.patch.yml involved)
    const persisted = JSON.parse(await readFile(settingsFile, 'utf8'))
    assert.equal(persisted.accounts.length, 1)
    const serialized = JSON.stringify(persisted)
    assert.ok(!serialized.includes('lisiSecretPw'))
    assert.ok(!serialized.includes('preexisting_pat_1234567890'))

    for (const fn of effects) fn()
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

function providerOfTest(acc) {
  return `trae-multi-${acc.key}`
}

test('Host HTTP 状态与动作接口：任何账号的错误/状态响应都不包含 PAT、密码或 Token', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'dsh-tm-http-'))
  try {
    const settingsFile = join(tmp, 'settings.json')
    const secretPat = 'super_secret_pat_value_abcdef0123456789'
    const secretPw = 'console_pw_super_secret_9999'
    // Mock upstream rejects PAT and echoes it back in the error message (worst case!)
    const maliciousFetch = async (url) => {
      if (String(url).includes('ExchangeToken')) {
        return jsonResponse({ ResponseMetadata: { Error: { Code: 'InvalidToken', Message: `bad token ${secretPat}` } } }, 401)
      }
      if (String(url).includes('login')) {
        return jsonResponse({ code: 1001, message: `password ${secretPw} wrong` }, 401)
      }
      return jsonResponse({ code: 0, user_entitlement_pack_list: [] })
    }
    const mem = makeMemCredentials()
    const routes = new Map()
    const { ctx, effects } = makeMockCtx({ credentials: mem, fetchRoutes: routes })
    const host = createTraeMultiHost(ctx, {}, { settingsFilePath: settingsFile, fetch: maliciousFetch })
    await host.ready

    const actionRoute = routes.get(ACTION_ROUTE)
    assert.ok(actionRoute, 'action route registered')

    const callAction = async (action, input) => {
      const res = await actionRoute.fetch(new Request(`http://localhost${ACTION_ROUTE}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action, input }),
      }))
      const json = await res.json()
      return { status: res.status, json, raw: JSON.stringify(json) }
    }

    const { json: created } = await callAction('createAccount', { edition: 'enterprise', label: '泄露测试' })
    const accountId = created.value.accountId

    const patRes = await callAction('savePat', { accountId, pat: secretPat })
    assert.ok(!patRes.raw.includes(secretPat), `PAT leaked in savePat response: ${patRes.raw}`)

    const conRes = await callAction('saveConsole', { accountId, email: 'test@x.com', password: secretPw })
    assert.ok(!conRes.raw.includes(secretPw), `password leaked in saveConsole response: ${conRes.raw}`)
    assert.ok(!conRes.raw.includes(secretPat), `PAT leaked in saveConsole state: ${conRes.raw}`)

    const stateRes = await routes.get(STATE_ROUTE).fetch(new Request(`http://localhost${STATE_ROUTE}?refresh=1`))
    const stateText = await stateRes.text()
    assert.ok(!stateText.includes(secretPat))
    assert.ok(!stateText.includes(secretPw))

    for (const fn of effects) fn()
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('PAT 个人积分解析：秒级 end_time 不误判过期、跳过「免费」占位项、读取上游 total_balance / credit_category_summaries', () => {
  const now = Date.now()
  const secEnd = Math.floor((now + 10 * 86400000) / 1000) // seconds, not ms
  const parsed = parsePersonalPacks({
    is_credits_billing: true,
    total_balance: 600,
    total_quota: 600,
    credit_category_summaries: [{ category: 4, remaining_credits: 600, quota_credits: 600, earliest_expire_time_ms: secEnd * 1000 }],
    user_entitlement_pack_list: [
      { display_desc: '免费', entitlement_base_info: { product_type: 0, end_time: secEnd, quota: { enable_solo_agent: true } }, usage: {} },
      { display_desc: '每月登录赠送', entitlement_base_info: { end_time: secEnd, quota: { credits_limit: 500 } }, usage: {} },
      { display_desc: '签到奖励', entitlement_base_info: { end_time: secEnd + 100, quota: { credits_limit: 50 } }, usage: {} },
      { display_desc: '签到奖励', entitlement_base_info: { end_time: secEnd + 200, quota: { credits_limit: 50 } }, usage: {} },
    ],
  }, now)
  assert.equal(parsed.available, true)
  assert.equal(parsed.packCount, 3, 'skips non-quota free plan marker, keeps 1 gift + 2 check-in packs')
  assert.equal(parsed.incompleteCount, 0)
  assert.equal(parsed.packs[0].limit, 500)
  assert.ok(parsed.packs[0].endsAt > now)
  assert.equal(parsed.summary.totalBalance, 600)
  assert.equal(parsed.summary.totalQuota, 600)

  // Enterprise account WITHOUT console configured -> NEVER puts personal credits in primary;
  // primary is `missing-console`, personal packs stay separate in `personal` as reference only.
  const acc = normalizeAccount({ id: 'acc_noseat1', key: 'ns1', edition: 'enterprise' })
  const view = buildAccountQuotaView({ account: acc, consoleConfigured: false, personalPacks: parsed })
  assert.equal(view.primary.kind, 'missing-console')
  assert.equal(view.personal.available, true)
  assert.equal(view.personal.summary.totalBalance, 600)
  assert.equal(view.personal.summary.totalQuota, 600)
  // Personal edition account DOES use personal packs as primary (explicitly chosen at creation)
  const pAcc = normalizeAccount({ id: 'acc_p1', key: 'p1', edition: 'personal' })
  const pView = buildAccountQuotaView({ account: pAcc, consoleConfigured: false, personalPacks: parsed })
  assert.equal(pView.primary.kind, 'personal-non-seat')
  assert.equal(pView.primary.remaining, 600)
})

test('归属一致性拦截：模型 JWT 的 user_id 与控制台席位 user_id 不一致时绝不把别人席位当本账号余额展示', () => {
  const acc = normalizeAccount({ id: 'acc_mis1', key: 'mis1', edition: 'enterprise' })
  const seat = buildSeatLedger({
    quotaJson: { user_model_quota: { seat_pool_currency_quota: 500, paygo_currency_quota: 9999999999 } },
    coreJson: { Data: {} },
    detailJson: { items: [] },
    now: Date.now(),
  })
  const view = buildAccountQuotaView({
    account: acc,
    consoleConfigured: true,
    consoleResult: { state: 'ready', value: { seat, paygo: parsePaygoLedger({ user_model_quota: { paygo_currency_quota: 9999999999 } }) } },
    seatBinding: { checked: true, match: false, reason: '模型身份与控制台身份不同' },
  })
  assert.equal(view.seatMismatch, true)
  assert.equal(view.primary.kind, 'seat-mismatch')
  assert.equal(view.primary.remaining, undefined, 'mismatched seat remaining must NOT be surfaced as this account balance')
  assert.equal(view.primary.showConfigureAction, true)

  // Matching identity -> normal seat display
  const viewOk = buildAccountQuotaView({
    account: acc,
    consoleConfigured: true,
    consoleResult: { state: 'ready', value: { seat, paygo: parsePaygoLedger({ user_model_quota: { paygo_currency_quota: 9999999999 } }) } },
    seatBinding: { checked: true, match: true },
  })
  assert.equal(viewOk.primary.kind, 'seat')
  assert.equal(viewOk.primary.remaining, 500)
})

test('硬约束验证：SettingsStore 与 Host 完全不写 profile 的 cordis.patch.yml', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'dsh-tm-patch-'))
  try {
    // Simulate a fake profile cordis.patch.yml with third-party rows and comments
    const fakePatchPath = join(tmp, 'cordis.patch.yml')
    const originalContent = '# user comments and !!js expressions\n- id: other-plugin\n  config:\n    tokenEnv: SOME_OTHER_TOKEN\n'
    await writeFile(fakePatchPath, originalContent, 'utf8')
    // Plugin settings file lives in a DIFFERENT directory (simulated DSH_HOME separate from profile dir)
    const dshHome = join(tmp, 'home')
    const settingsFile = join(dshHome, 'dsh-trae-multi.settings.json')
    const store = new SettingsStore({ filePath: settingsFile })
    await store.load()
    await store.upsertAccount({ id: 'acc_x1', key: 'x1', label: 'A', edition: 'enterprise' })
    await store.updateUi({ showComposerWidget: true })

    const after = await readFile(fakePatchPath, 'utf8')
    assert.equal(after, originalContent, 'cordis.patch.yml must remain byte-for-byte identical')
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('名称规则：默认使用 PAT 上游读取到的 username；自定义后不被覆盖；可恢复默认', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'dsh-tm-label-'))
  try {
    const settingsFile = join(tmp, 'settings.json')
    const jwt = makeJwt({ data: { userId: 'u_czl_1' } }, Date.now() + 3600_000)
    const mem = makeMemCredentials()
    const ctx = makeMockCtx({ credentials: mem }).ctx
    let upstreamName = '测试用户甲'
    const tokenJwt = makeJwt({ data: { user_id: 'u_czl_1' } }, Date.now() + 3600_000)
    const mockFetch = async (url) => {
      const u = String(url)
      if (u.includes('ExchangeToken')) {
        return Response.json({ code: 0, data: { access_token: tokenJwt, token: tokenJwt, expires_in: 3600 } })
      }
      if (u.includes('GetUserInfo')) {
        return Response.json({ code: 0, data: { UserInfo: { UserID: 'u_czl_1', Username: upstreamName } } })
      }
      if (u.includes('config') || u.includes('model')) {
        return Response.json({ code: 0, data: { model_list: [{ config_name: 'm1', display_name: 'M1', model_name: 'M1', max_context_tokens: 200000 }] } })
      }
      return Response.json({ code: 0, data: {} })
    }
    const host = createTraeMultiHost(ctx, {}, { settingsFilePath: settingsFile, fetch: mockFetch })
    await host.ready
    const created = await host.handleAction('createAccount', { edition: 'enterprise' })
    assert.equal(created.ok, true)
    const id = created.accountId
    const accBefore = (await host.getPublicState()).accounts.find(a => a.id === id)
    assert.equal(accBefore.labelCustom, false)

    await host.handleAction('savePat', { accountId: id, pat: 'label_test_pat_123456789', verify: false })
    await host.handleAction('refreshIdentity', { accountId: id })
    const accAfterPat = (await host.getPublicState()).accounts.find(a => a.id === id)
    assert.equal(accAfterPat.label, '测试用户甲')
    assert.equal(accAfterPat.labelCustom, false)

    // Custom name overrides and sticks even when upstream username changes
    await host.handleAction('updateAccount', { accountId: id, patch: { label: '主用号' } })
    assert.equal((await host.getPublicState()).accounts.find(a => a.id === id).label, '主用号')
    upstreamName = '别的名字'
    await host.handleAction('refreshIdentity', { accountId: id })
    const accCustom = (await host.getPublicState()).accounts.find(a => a.id === id)
    assert.equal(accCustom.label, '主用号')
    assert.equal(accCustom.labelCustom, true)

    // Reset back to default -> follows upstream username again
    await host.handleAction('updateAccount', { accountId: id, patch: { resetLabelCustom: true } })
    const accReset = (await host.getPublicState()).accounts.find(a => a.id === id)
    assert.equal(accReset.label, '别的名字')
    assert.equal(accReset.labelCustom, false)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('启动乱序回归：llm 先就绪、settings 磁盘后读、credentials 最后注入时，路由最终一定注册到 llm 且 listModels 有值', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'dsh-tm-order-'))
  try {
    const settingsFile = join(tmp, 'settings.json')
    // Pre-seed settings.json with one logged-in account (own PAT ref) and 2 enabled models
    const { writeFile: wf } = await import('node:fs/promises')
    await wf(settingsFile, JSON.stringify({
      version: 1,
      ui: {},
      accounts: [{
        id: 'acc_ord1', key: 'ord1', label: '乱序号', edition: 'enterprise', enabled: true,
        patRef: 'TRAE_MULTI_ORD1_PAT',
        catalogInitialized: true,
        enabledModelIds: ['M1', 'M2'],
        catalogModels: [
          { id: 'M1', name: 'M1', configName: 'm1', key: 'm1__dev', contextWindow: 200000 },
          { id: 'M2', name: 'M2', configName: 'm2', key: 'm2__dev', contextWindow: 200000 },
          { id: 'M3', name: 'M3', configName: 'm3', key: 'm3__dev', contextWindow: 200000 },
        ],
      }],
    }), 'utf8')

    const mem = makeMemCredentials({ TRAE_MULTI_ORD1_PAT: 'pat_order_test_123456789' })
    const adaptersMap = new Map()
    const llmFake = {
      registerAdapter(providers, adapter) {
        // Strict parity with DSH `LlmRuntime.prepareRoutes`
        for (const p of providers) {
          const info = adapter.providerInfo(p)
          if (!info || info.id !== p || typeof info.name !== 'string' || !info.name) throw new Error('invalid providerInfo')
          adapter.providerRetryPolicy(p)
        }
        if (typeof adapter.prepareCall !== 'function' || typeof adapter.imageRequestPricing !== 'function') {
          throw new Error('adapter missing LlmAdapter methods')
        }
        for (const p of providers) adaptersMap.set(p, adapter)
        const h = () => { for (const [k, v] of adaptersMap) if (v === adapter) adaptersMap.delete(k) }
        h.replace = next => { for (const [k, v] of [...adaptersMap]) if (v === adapter) adaptersMap.delete(k); for (const p of next) adaptersMap.set(p, adapter) }
        return h
      },
    }

    // Simulate cold start: ctx.get('credentials') and ctx.get('llm') return UNDEFINED initially!
    let credReady = false
    let llmReady = false
    const handlers = new Map()
    const routes = new Map()
    const ctx = {
      logger: { info: () => {}, warn: () => {} },
      get(name) {
        if (name === 'credentials') return credReady ? mem : undefined
        if (name === 'llm') return llmReady ? llmFake : undefined
        return undefined
      },
      on() {},
      emit(ev, ...args) { for (const fn of handlers.get(ev) || []) fn(...args) },
      effect(fn) { return fn() },
      inject(services, cb) {
        // Simulate Cordis deferred injection: queue callbacks and flush only when services become ready
        pendingInjections.push({ services, cb })
      },
    }
    const pendingInjections = []
    const flushReady = () => {
      for (const item of [...pendingInjections]) {
        if (item.services.every(s => ctx.get(s))) {
          pendingInjections.splice(pendingInjections.indexOf(item), 1)
          const child = { get: n => ctx.get(n) }
          item.cb(child)
        }
      }
    }

    const host = createTraeMultiHost(ctx, {}, { settingsFilePath: settingsFile, fetch: async () => { throw new Error('offline') } })
    // Step 1: llm becomes ready BEFORE settings.load completes and BEFORE credentials
    llmReady = true
    flushReady()
    await host.ready
    assert.ok(adaptersMap.has('trae-multi-ord1'), 'route registered after settings load even before credentials ready')

    // Step 2: credentials becomes ready last -> must still have the route registered (not wiped)
    credReady = true
    flushReady()
    await new Promise(r => setTimeout(r, 50))
    assert.ok(adaptersMap.has('trae-multi-ord1'), 'route still registered after credentials late injection')

    // Step 3: listModels returns ONLY checked models M1 and M2 (never M3)
    const models = await adaptersMap.get('trae-multi-ord1').listModels('trae-multi-ord1')
    assert.deepEqual(models.map(m => m.id), ['M1', 'M2'])
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('凭据清理与版本切换：clearModelAuth 只清本账号自有 PAT/OAuth；切换 edition 同步默认 loginHost/apiHost', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'dsh-tm-ed-'))
  try {
    const settingsFile = join(tmp, 'settings.json')
    const mem = makeMemCredentials()
    const routes = new Map()
    const { ctx, effects } = makeMockCtx({ credentials: mem, fetchRoutes: routes })
    const host = createTraeMultiHost(ctx, {}, { settingsFilePath: settingsFile, fetch: async () => { throw new Error('offline') } })
    await host.ready

    const c = await host.handleAction('createAccount', { edition: 'enterprise', label: 'E' })
    const accountId = c.accountId
    await host.handleAction('savePat', { accountId, pat: 'clear_test_pat_123456789', verify: false })
    let st = await host.getPublicState()
    let acc = st.accounts.find(a => a.id === accountId)
    assert.equal(acc.credentials.model.loggedIn, true)

    // clearModelAuth removes own PAT ref so account becomes logged out
    await host.handleAction('clearModelAuth', { accountId })
    st = await host.getPublicState()
    acc = st.accounts.find(a => a.id === accountId)
    assert.equal(acc.credentials.model.loggedIn, false)
    assert.equal(mem._refs.has('TRAE_MULTI_' + acc.key.toUpperCase() + '_PAT'), false)

    // Switch enterprise -> personal: default loginHost switches from console.enterprise.trae.cn to www.trae.cn
    await host.handleAction('updateAccount', { accountId, patch: { edition: 'personal' } })
    st = await host.getPublicState()
    acc = st.accounts.find(a => a.id === accountId)
    assert.equal(acc.loginHost, 'https://www.trae.cn')
    assert.equal(acc.apiHost, 'https://api.trae.cn')
    assert.equal(acc.gatewayHost, 'https://trae-api-cn.mchost.guru')

    for (const fn of effects) fn()
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('额度刷新节流：非强制刷新 5 分钟内直接返回缓存，控制台 API 不被每分钟轮询；force 绕过节流', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'dsh-tm-throttle-'))
  try {
    const settingsFile = join(tmp, 'settings.json')
    const mem = makeMemCredentials()
    const routes = new Map()
    const { ctx, effects } = makeMockCtx({ credentials: mem, fetchRoutes: routes })

    let consoleApiCalls = 0
    const mockFetch = async (url, init) => {
      const u = String(url)
      if (u.includes('login')) {
        return jsonResponse({ code: 0 }, 200, { 'set-cookie': 'X-Cloudide-Tob-Session=s1; Path=/' })
      }
      if (u.includes('get_personal_quota') || u.includes('get_personal_core_data') || u.includes('get_user_token_usage_detail')) {
        consoleApiCalls++
        if (u.includes('get_personal_quota')) return jsonResponse({ code: 0, user_model_quota: { seat_pool_currency_quota: 100, paygo_currency_quota: 9999999999 } })
        if (u.includes('get_personal_core_data')) return jsonResponse({ code: 0, Data: { ChatStartTime: Date.now() - 3600_000, ChatEndTime: Date.now() } })
        return jsonResponse({ code: 0, items: [{ model_name: 'Kimi', total_cost_currency: 10 }] })
      }
      if (u.includes('ExchangeToken')) return jsonResponse({ Result: { Token: makeJwt(Date.now() + 3600_000), TokenExpireAt: Date.now() + 3600_000 } })
      throw new Error('unexpected fetch ' + url)
    }

    const host = createTraeMultiHost(ctx, {}, { settingsFilePath: settingsFile, fetch: mockFetch })
    await host.ready
    const c = await host.handleAction('createAccount', { edition: 'enterprise', label: '节流号' })
    const accountId = c.accountId
    await host.handleAction('saveConsole', { accountId, email: 'throttle@corp.cn', password: 'throttlePass123', test: false })

    // First forced refresh -> console APIs called
    await host.refreshAccountQuota(accountId, { force: true })
    const afterFirst = consoleApiCalls
    assert.ok(afterFirst >= 3, 'forced refresh performs the full quota/core/detail round trip')

    // Non-forced refresh within the staleness window -> returns cache, ZERO new console calls
    const cached = await host.refreshAccountQuota(accountId, { force: false })
    assert.equal(consoleApiCalls, afterFirst, 'background refresh within QUOTA_STALE_MS must not hit console APIs')
    assert.ok(cached, 'cached quota view returned')

    // Even when quotaLoading is false and quota exists — repeated non-forced calls stay cached
    await host.refreshAccountQuota(accountId, { force: false })
    await host.refreshAccountQuota(accountId, { force: false })
    assert.equal(consoleApiCalls, afterFirst, 'repeated background refreshes stay throttled')

    // Forced refresh bypasses the gate
    await host.refreshAccountQuota(accountId, { force: true })
    assert.ok(consoleApiCalls > afterFirst, 'force refresh always bypasses the staleness gate')

    for (const fn of effects) fn()
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('信任域校验：apiHost 指向私有地址时模型调用与目录拉取拒绝发送令牌（UNTRUSTED_HOST）', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'dsh-tm-untrusted-'))
  try {
    const settingsFile = join(tmp, 'settings.json')
    const mem = makeMemCredentials()
    const { ctx, adaptersMap, effects } = makeMockCtx({ credentials: mem })

    const sentTokens = []
    const mockFetch = async (url, init) => {
      const u = String(url)
      // Any request leaving the machine records its destination; token header if present
      sentTokens.push({ url: u, auth: init?.headers?.authorization || '' })
      if (u.includes('ExchangeToken')) return jsonResponse({ Result: { Token: makeJwt(Date.now() + 3600_000), TokenExpireAt: Date.now() + 3600_000 } })
      if (u.includes('batch_get_detail_param')) {
        return jsonResponse({ function_configs: [{ function: 'chat', config_info_list: [
          { config_name: 'kimi-k3', display_config: { display_name: 'Kimi-K3' }, model_detail_list: [{ model_name: 'kimi-k3__dev' }] },
        ] }] })
      }
      if (u.endsWith('llm_raw_chat')) return sseResponse([{ event: 'output', data: { response: 'hi' } }, { event: 'done', data: {} }])
      throw new Error('unexpected fetch ' + url)
    }

    const host = createTraeMultiHost(ctx, {}, { settingsFilePath: settingsFile, fetch: mockFetch })
    await host.ready
    const c = await host.handleAction('createAccount', { edition: 'enterprise', label: '私网号' })
    const accountId = c.accountId
    await host.handleAction('savePat', { accountId, pat: 'untrusted_pat_123456789', verify: true })
    assert.equal(sentTokens.filter(t => t.auth).length > 0, true, 'sanity: official hosts received the token during setup')

    // User edits apiHost to a private address via updateAccount
    await host.handleAction('updateAccount', { accountId, patch: { apiHost: 'http://192.168.1.50:9000' } })
    sentTokens.length = 0

    const st = await host.getPublicState()
    const acc = st.accounts.find(a => a.id === accountId)
    const route = acc.provider
    const adapter = adaptersMap.get(route)
    assert.ok(adapter, 'route still registered')

    // Model stream() must refuse to send the JWT to the private host
    await assert.rejects(
      () => adapter.stream({ provider: route, model: acc.enabledModelIds[0] || 'Kimi-K3', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }).next(),
      err => err.code === 'UNTRUSTED_HOST',
    )

    // Catalog fetch through the same untrusted host must also refuse
    await assert.rejects(
      () => host.ensureCatalog(accountId, true),
      err => err.code === 'UNTRUSTED_HOST',
    )

    // The JWT never left for the private address
    assert.equal(sentTokens.some(t => t.url.includes('192.168.1.50')), false, 'no request with token reached the private host')

    for (const fn of effects) fn()
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('HTTP Origin 校验：跨来源请求 403 拒绝；无 Origin（内部调用）与同源放行', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'dsh-tm-origin-'))
  try {
    const settingsFile = join(tmp, 'settings.json')
    const mem = makeMemCredentials()
    const routes = new Map()
    const { ctx, effects } = makeMockCtx({ credentials: mem, fetchRoutes: routes })
    const host = createTraeMultiHost(ctx, {}, { settingsFilePath: settingsFile, fetch: async () => { throw new Error('offline') } })
    await host.ready

    const actionRoute = routes.get(ACTION_ROUTE)
    const stateRoute = routes.get(STATE_ROUTE)
    assert.ok(actionRoute && stateRoute)

    const call = (route, path, headers = {}) => route.fetch(new Request(`http://localhost${path}`, {
      method: path === ACTION_ROUTE ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', ...headers },
      ...(path === ACTION_ROUTE ? { body: JSON.stringify({ action: 'updateUi', input: { patch: {} } }) } : {}),
    }))

    // Cross-origin evil page -> 403 before any handler logic
    const evil = await call(actionRoute, ACTION_ROUTE, { origin: 'https://evil.example.com', host: 'localhost' })
    assert.equal(evil.status, 403)
    const evilBody = await evil.json()
    assert.equal(evilBody.error.code, 'FORBIDDEN_ORIGIN')

    // Cross-origin state read is refused too (prevents cross-site state probing)
    const evilState = await call(stateRoute, STATE_ROUTE, { origin: 'https://evil.example.com', host: 'localhost' })
    assert.equal(evilState.status, 403)

    // Same-origin GUI request passes
    const sameOrigin = await call(actionRoute, ACTION_ROUTE, { origin: 'http://localhost', host: 'localhost' })
    assert.equal(sameOrigin.status, 200)

    // Non-browser caller (no Origin header) passes — DSH internals & tests
    const noOrigin = await call(stateRoute, STATE_ROUTE)
    assert.equal(noOrigin.status, 200)

    for (const fn of effects) fn()
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

if (import.meta.url.endsWith('stage2.test.mjs') || process.argv[1]?.endsWith('stage2.test.mjs')) {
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
  process.stdout.write(`\n[stage2] ${passed}/${tests.length} passed\n`)
}
