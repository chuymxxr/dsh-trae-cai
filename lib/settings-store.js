/**
 * Plugin-owned non-secret settings persistence.
 *
 * WHY a dedicated JSON file instead of configEditor / settings.mutate:
 * This plugin never writes to the profile's `cordis.patch.yml`. All mutable
 * non-secret settings live in `<DSH_HOME>/dsh-trae-multi.settings.json` via atomic
 * temp+rename writes.
 *
 * Secrets NEVER go here — they go through `ctx.credentials`.
 */

import { readFile, writeFile, rename, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { normalizeAccount, normalizeUiPreferences, randomAccountKey } from './accounts.js'

export function defaultSettingsFilePath(env = process.env) {
  const dshHome = env.DSH_HOME && env.DSH_HOME.trim()
    ? env.DSH_HOME.trim()
    : join(homedir(), '.dsh')
  return join(dshHome, 'dsh-trae-multi.settings.json')
}

export class SettingsStore {
  constructor(options = {}) {
    this.filePath = options.filePath || defaultSettingsFilePath()
    this.accounts = []
    this.ui = normalizeUiPreferences(undefined)
    this.writeChain = Promise.resolve()
    this.loaded = false
    this.loadWarning = ''
  }

  async load() {
    let raw
    try {
      raw = JSON.parse(await readFile(this.filePath, 'utf8'))
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        // Corrupt file: keep a backup aside rather than losing user's account metadata.
        try {
          const backup = `${this.filePath}.corrupt-${Date.now()}.bak`
          await rename(this.filePath, backup)
          this.loadWarning = `设置文件解析失败，原文件已备份为 ${backup}；请重新添加账号。`
        } catch { /* ignore */ }
      }
      this.loaded = true
      return this.snapshot()
    }
    if (raw && typeof raw === 'object') {
      const usedKeys = new Set()
      const normalized = []
      for (const [i, item] of (Array.isArray(raw.accounts) ? raw.accounts : []).entries()) {
        const acc = normalizeAccount(item, i)
        if (!acc) continue
        // Ensure uniqueness of provider route key. IMPORTANT: only the KEY is
        // reassigned — the account `id` stays untouched so the OAuth grant
        // record key (`dsh-trae-multi/<id>-oauth`) and any credential refs
        // derived from the original id keep pointing at the stored secrets.
        if (usedKeys.has(acc.key)) {
          let newKey = randomAccountKey()
          while (usedKeys.has(newKey)) newKey = randomAccountKey()
          acc.key = newKey
        }
        usedKeys.add(acc.key)
        normalized.push(acc)
      }
      this.accounts = normalized
      this.ui = normalizeUiPreferences(raw.ui)
    }
    this.loaded = true
    return this.snapshot()
  }

  snapshot() {
    return {
      accounts: structuredClone(this.accounts),
      ui: structuredClone(this.ui),
    }
  }

  getAccount(accountId) {
    return this.accounts.find(a => a.id === accountId)
  }

  /** Persist current in-memory snapshot atomically (serialized write queue). */
  persist() {
    const payload = JSON.stringify({ version: 1, accounts: this.accounts, ui: this.ui }, null, 2)
    const target = this.filePath
    const task = this.writeChain.then(async () => {
      await mkdir(dirname(target), { recursive: true })
      const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
      await writeFile(tmp, payload, { encoding: 'utf8', mode: 0o600 })
      await rename(tmp, target)
    })
    this.writeChain = task.catch(() => { /* keep queue alive */ })
    return task
  }

  async upsertAccount(rawAccount) {
    const index = this.accounts.findIndex(a => a.id === rawAccount?.id || (rawAccount?.key && a.key === rawAccount.key))
    const account = normalizeAccount(rawAccount, index >= 0 ? index : this.accounts.length)
    if (!account) throw new TypeError('账号数据无效')
    // Enforce unique route key across accounts
    const collision = this.accounts.find(a => a.key === account.key && a.id !== account.id)
    if (collision) throw new Error(`账号标识 key 冲突：${account.key}`)

    if (index >= 0) {
      // Preserve model catalog and selection unless explicitly provided.
      const prev = this.accounts[index]
      if (rawAccount.enabledModelIds === undefined) account.enabledModelIds = prev.enabledModelIds
      if (rawAccount.catalogModels === undefined) account.catalogModels = prev.catalogModels
      if (rawAccount.catalogInitialized === undefined) account.catalogInitialized = prev.catalogInitialized
      if (rawAccount.catalogFetchedAt === undefined) account.catalogFetchedAt = prev.catalogFetchedAt
      this.accounts[index] = account
    } else {
      this.accounts.push(account)
    }
    await this.persist()
    return this.getAccount(account.id)
  }

  async updateAccount(accountId, patchFn) {
    const index = this.accounts.findIndex(a => a.id === accountId)
    if (index < 0) return undefined
    const nextRaw = patchFn(structuredClone(this.accounts[index]))
    return this.upsertAccount(nextRaw)
  }

  async removeAccount(accountId) {
    const before = this.accounts.length
    this.accounts = this.accounts.filter(a => a.id !== accountId)
    if (this.accounts.length !== before) await this.persist()
    return this.accounts.length !== before
  }

  async updateUi(patch) {
    this.ui = normalizeUiPreferences({ ...this.ui, ...(patch && typeof patch === 'object' ? patch : {}) })
    await this.persist()
    return structuredClone(this.ui)
  }
}
