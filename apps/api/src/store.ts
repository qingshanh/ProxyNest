import bcrypt from 'bcryptjs'
import fs from 'node:fs'
import type { AppConfig } from './config'
import type { AppDb } from './db'
import { toShareUri } from './codec'
import { sanitizePlainObject } from './security'
import type {
  AppSettings,
  ArtifactEntity,
  AuthUser,
  BackupImportResult,
  BackupImportSection,
  BackupPayload,
  DedupeMode,
  NodeEntity,
  NormalizedNode,
  ProbeCandidate,
  ReusableNodeEntity,
  PageResult,
  RunProgress,
  RunStatus,
  RunType,
  ShareStatus,
  ShareTargetType,
  SourceEntity,
  SubscriptionShareEntity,
  TestRunEntity,
  SecurityCheck,
  UnlockMap
} from './types'
import {
  HttpError,
  fromIntBool,
  newId,
  nowIso,
  randomToken,
  safeJsonParse,
  sha256,
  toIntBool,
  toMBps
} from './utils'

type Row = Record<string, unknown>
type PoolRow = Record<string, unknown>

type NodeFilters = {
  alive?: boolean
  protocol?: string
  country?: string
  unlock?: string
  minSpeedMBps?: number
  scope?: 'all' | 'current' | 'pool'
  page: number
  pageSize: number
  sort?: string
  order?: 'asc' | 'desc'
}

type PoolFilters = {
  page: number
  pageSize: number
  keepForReprobe?: boolean
  country?: string
  sort?: string
  order?: 'asc' | 'desc'
}

type ProbeCandidateFilters = {
  aliveOnly?: boolean
  includeAllPool?: boolean
}

type ReuseDecision = {
  keepForReprobe: boolean
  qualityScore: number
  successStreak: number
  failStreak: number
  aliveFailStreak: number
  speedFailStreak: number
  latencyFailStreak: number
  nextRecheckAt: string | null
  poolReason: string | null
  removeFromPool?: boolean
}

const securityRiskOf = (node: Partial<NodeEntity> | null | undefined): string => node?.security?.risk ?? 'unknown'
const DANGEROUS_MERGE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const USERNAME_PATTERN = /^[a-zA-Z0-9_.-]{3,32}$/
const ALLOWED_SETTINGS_KEYS = new Set([
  'auth',
  'dedupe',
  'subscriptions',
  'probeTimeouts',
  'unlockTest',
  'geoip',
  'github',
  'concurrency',
  'reusablePool',
  'export',
  'telegram',
  'schedule',
  'publicBaseUrl'
])
const DUMMY_PASSWORD_HASH = bcrypt.hashSync('__proxynest_dummy_timing_guard__', 12)
const DEFAULT_PASSWORDS = ['change-me-before-start', 'admin']

const deepMerge = <T extends Record<string, unknown>>(base: T, patch: Record<string, unknown>): T => {
  const out: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (DANGEROUS_MERGE_KEYS.has(key)) continue
    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      base[key] &&
      typeof base[key] === 'object' &&
      !Array.isArray(base[key])
    ) {
      out[key] = deepMerge(base[key] as Record<string, unknown>, value as Record<string, unknown>)
    } else {
      out[key] = value
    }
  }
  return out as T
}

export class Store {
  private lastSessionCleanupAt = 0

  constructor(
    private readonly db: AppDb,
    private readonly config: AppConfig
  ) {}

  async bootstrap(): Promise<void> {
    await this.ensureAdminUser()
    this.ensureSettings()
    this.deleteExpiredSessions()
    this.pruneDeadCurrentNodes()
    this.pruneRunsByAge(this.getSettings().schedule.runHistoryRetentionDays)
  }

  async ensureAdminUser(): Promise<void> {
    const existing = this.db.get<Row>('SELECT id, username, password_hash FROM users LIMIT 1')
    if (existing) {
      if (!existing.username || String(existing.username).trim() === '') {
        this.db.run('UPDATE users SET username = ?, updated_at = ? WHERE id = ?', [
          this.config.adminUsername,
          nowIso(),
          String(existing.id)
        ])
      }
      await this.upgradeDefaultAdminPassword(existing)
      return
    }
    const id = 'u_1'
    const now = nowIso()
    const hash = await bcrypt.hash(this.config.adminPassword, 12)
    this.db.run(
      'INSERT INTO users (id, username, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      [id, this.config.adminUsername, hash, now, now]
    )
  }

  private async upgradeDefaultAdminPassword(user: Row): Promise<void> {
    if (!this.config.adminPassword || this.config.adminPassword === 'admin') return
    const stillDefault = await bcrypt.compare('admin', String(user.password_hash))
    if (!stillDefault) return
    const userId = String(user.id)
    const hash = await bcrypt.hash(this.config.adminPassword, 12)
    this.db.run('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?', [
      hash,
      nowIso(),
      userId
    ])
    this.db.run('DELETE FROM sessions WHERE user_id = ?', [userId])
  }

  async verifyCredentials(username: string, password: string): Promise<AuthUser | null> {
    const trimmed = username.trim()
    if (!trimmed || !password) {
      await bcrypt.compare(password || '', DUMMY_PASSWORD_HASH)
      return null
    }
    const user = this.db.get<Row>(
      'SELECT id, username, password_hash FROM users WHERE LOWER(username) = LOWER(?) LIMIT 1',
      [trimmed]
    )
    if (!user) {
      await bcrypt.compare(password, DUMMY_PASSWORD_HASH)
      return null
    }
    const ok = await bcrypt.compare(password, String(user.password_hash))
    if (!ok) return null
    return {
      id: String(user.id),
      username: String(user.username || this.config.adminUsername)
    }
  }

  async isUsingDefaultPassword(userId: string): Promise<boolean> {
    const user = this.db.get<Row>('SELECT password_hash FROM users WHERE id = ? LIMIT 1', [userId])
    if (!user) return false
    const hash = String(user.password_hash)
    for (const candidate of DEFAULT_PASSWORDS) {
      if (await bcrypt.compare(candidate, hash)) return true
    }
    return false
  }

  async updateAccount(
    userId: string,
    input: { oldPassword: string; newUsername?: string; newPassword?: string }
  ): Promise<AuthUser> {
    const user = this.db.get<Row>('SELECT id, username, password_hash FROM users WHERE id = ? LIMIT 1', [userId])
    if (!user) {
      throw new HttpError(404, 'USER_NOT_FOUND', '账号不存在')
    }
    const ok = await bcrypt.compare(input.oldPassword, String(user.password_hash))
    if (!ok) {
      throw new HttpError(400, 'BAD_PASSWORD', '旧密码错误')
    }

    const currentUsername = String(user.username || this.config.adminUsername)
    const nextUsername = input.newUsername !== undefined ? input.newUsername.trim() : currentUsername
    const usernameChanged = nextUsername !== currentUsername
    const passwordChanged = input.newPassword !== undefined && input.newPassword.length > 0

    if (!usernameChanged && !passwordChanged) {
      throw new HttpError(400, 'NO_CHANGE', '请填写新的用户名或新密码')
    }
    if (usernameChanged) {
      if (!USERNAME_PATTERN.test(nextUsername)) {
        throw new HttpError(400, 'BAD_USERNAME', '用户名需为 3-32 位字母、数字、点、下划线或短横线')
      }
      const conflict = this.db.get<Row>(
        'SELECT id FROM users WHERE LOWER(username) = LOWER(?) AND id <> ? LIMIT 1',
        [nextUsername, userId]
      )
      if (conflict) {
        throw new HttpError(409, 'USERNAME_TAKEN', '该用户名已被占用')
      }
    }
    if (passwordChanged && input.newPassword!.length < 8) {
      throw new HttpError(400, 'WEAK_PASSWORD', '新密码长度至少为 8 位')
    }

    const nextHash = passwordChanged
      ? await bcrypt.hash(input.newPassword!, 12)
      : String(user.password_hash)

    this.db.run('UPDATE users SET username = ?, password_hash = ?, updated_at = ? WHERE id = ?', [
      nextUsername,
      nextHash,
      nowIso(),
      userId
    ])
    this.deleteAllSessionsForUser(userId)
    return {
      id: userId,
      username: nextUsername
    }
  }

  deleteAllSessionsForUser(userId: string): void {
    this.db.run('DELETE FROM sessions WHERE user_id = ?', [userId])
  }

  createSession(userId: string, meta?: { ip?: string; userAgent?: string }): string {
    this.maybeDeleteExpiredSessions()
    const token = randomToken()
    const now = new Date()
    const settings = this.getSettings()
    const expires = new Date(now.getTime() + settings.auth.sessionTtlDays * 24 * 60 * 60 * 1000)
    this.db.run(
      'INSERT INTO sessions (id, token_hash, user_id, ip, user_agent, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [
        newId('sess'),
        sha256(token),
        userId,
        meta?.ip ? meta.ip.slice(0, 128) : null,
        meta?.userAgent ? meta.userAgent.slice(0, 512) : null,
        expires.toISOString(),
        now.toISOString()
      ]
    )
    return token
  }

  getSessionUser(token: string): AuthUser | null {
    const row = this.db.get<Row>(
      `SELECT u.id AS user_id, u.username AS username
       FROM sessions s
       INNER JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ?
       LIMIT 1`,
      [sha256(token), nowIso()]
    )
    if (!row) return null
    return {
      id: String(row.user_id),
      username: String(row.username || this.config.adminUsername)
    }
  }

  deleteSession(token: string): void {
    this.db.run('DELETE FROM sessions WHERE token_hash = ?', [sha256(token)])
  }

  deleteExpiredSessions(): void {
    this.lastSessionCleanupAt = Date.now()
    this.db.run('DELETE FROM sessions WHERE expires_at <= ?', [nowIso()])
  }

  private maybeDeleteExpiredSessions(): void {
    if (Date.now() - this.lastSessionCleanupAt < 10 * 60 * 1000) return
    this.deleteExpiredSessions()
  }

  ensureSettings(): void {
    const settings = this.db.get<Row>("SELECT key FROM settings WHERE key = 'app'")
    if (settings) {
      this.migrateSettingsDefaults()
      return
    }
    this.saveSettings(this.defaultSettings())
  }

  private migrateSettingsDefaults(): void {
    const settings = this.getSettings()
    let changed = false
    if (settings.dedupe.defaultMode === 'normalized_config') {
      settings.dedupe.defaultMode = 'endpoint'
      changed = true
    }
    if (!this.config.publicBaseUrl && settings.publicBaseUrl === 'http://localhost:8080') {
      settings.publicBaseUrl = ''
      changed = true
    }
    if (settings.concurrency.aliveRecommended === 100) {
      settings.concurrency.aliveRecommended = 300
      changed = true
    }
    if ([8, 12].includes(settings.concurrency.speedRecommended)) {
      settings.concurrency.speedRecommended = 4
      changed = true
    }
    if (!('databaseUrl' in (settings.geoip as unknown as Record<string, unknown>))) {
      settings.geoip = { ...this.defaultSettings().geoip, ...(settings.geoip as unknown as Record<string, unknown>) }
      changed = true
    }
    if (!settings.unlockTest || typeof settings.unlockTest !== 'object') {
      settings.unlockTest = this.defaultSettings().unlockTest
      changed = true
    }
    if (!settings.probeTimeouts || typeof settings.probeTimeouts !== 'object') {
      settings.probeTimeouts = this.defaultSettings().probeTimeouts
      changed = true
    }
    if (!('absoluteMinSpeedMBps' in (settings.reusablePool as unknown as Record<string, unknown>))) {
      settings.reusablePool.absoluteMinSpeedMBps = 1
      changed = true
    }
    if (!('maxPoolSize' in (settings.reusablePool as unknown as Record<string, unknown>))) {
      settings.reusablePool.maxPoolSize = 1200
      changed = true
    }
    if (!settings.export || typeof settings.export !== 'object') {
      settings.export = this.defaultSettings().export
      changed = true
    }
    if (changed) this.saveSettings(settings)
  }

  defaultSettings(): AppSettings {
    return {
      auth: {
        sessionTtlDays: this.config.sessionTtlDays
      },
      dedupe: {
        defaultMode: 'endpoint'
      },
      subscriptions: {
        autoDeleteFailedFetches: 3,
        maxNodesPerSource: this.config.subscriptionMaxNodesPerSource,
        maxNodesPerBatch: this.config.subscriptionMaxNodesPerBatch,
        truncateOverLimit: true
      },
      probeTimeouts: {
        aliveMs: 30000,
        speedMs: 30000,
        unlockMs: 30000
      },
      unlockTest: {
        openai: 'https://chatgpt.com/',
        youtube: 'https://www.youtube.com/premium',
        netflix: 'https://www.netflix.com/title/80018499',
        disney: 'https://www.disneyplus.com/'
      },
      geoip: {
        mode: 'local_with_api_fallback',
        apiUrl: '',
        databaseUrl: 'https://downloads.ip66.dev/db/ip66.mmdb',
        autoUpdate: false,
        updateCron: '0 3 * * *',
        lastUpdatedAt: null,
        lastUpdateError: null
      },
      github: {
        rawProxyPrefix: this.config.githubRawProxyPrefix,
        apiBaseUrl: this.config.githubApiBaseUrl || 'https://api.github.com',
        token: this.config.githubToken,
        tokenSet: Boolean(this.config.githubToken),
        discovery: {
          enabled: false,
          searchDays: 7,
          maxRepos: 40,
          maxCandidates: 120,
          maxAdditions: 30,
          concurrency: 12,
          validateCandidates: true,
          queries: [
            'clash subscription',
            'clash meta subscription',
            'v2ray subscription',
            'vless trojan subscription',
            'mihomo subscription',
            'proxy provider yaml',
            'free clash subscription',
            'free v2ray subscription',
            'clash nodes',
            'v2ray nodes',
            '免费 节点 订阅',
            'clash 订阅',
            'v2ray 订阅'
          ]
        }
      },
      concurrency: {
        aliveRecommended: 300,
        speedRecommended: 4,
        unlockRecommended: 40
      },
      reusablePool: {
        absoluteMinSpeedMBps: 1,
        minSpeedMBps: 3,
        maxLatencyMs: 800,
        removeAfterAliveFailures: 3,
        removeAfterSpeedFailures: 3,
        removeAfterLatencyFailures: 3,
        maxPoolSize: 1200
      },
      export: {
        smartClashTemplate: true
      },
      telegram: {
        enabled: this.config.telegramEnabled,
        botToken: this.config.telegramBotToken,
        botTokenSet: Boolean(this.config.telegramBotToken),
        chatId: this.config.telegramChatId,
        apiBaseUrl: this.config.telegramApiBaseUrl
      },
      schedule: {
        enabled: false,
        cron: '0 4 * * *',
        runHistoryRetentionDays: 30,
        tasks: [
          {
            id: 'full',
            type: 'full',
            enabled: false,
            cron: '0 4 * * *',
            notifyTelegram: true
          },
          {
            id: 'pool_alive',
            type: 'pool_alive',
            enabled: false,
            cron: '30 */6 * * *',
            notifyTelegram: false
          },
          {
            id: 'speed',
            type: 'speed',
            enabled: false,
            cron: '0 */8 * * *',
            notifyTelegram: false
          },
          {
            id: 'unlock',
            type: 'unlock',
            enabled: false,
            cron: '20 */8 * * *',
            notifyTelegram: false
          }
        ]
      },
      publicBaseUrl: this.config.publicBaseUrl,
      subToken: randomToken()
    }
  }

  getSettings(): AppSettings {
    const row = this.db.get<Row>("SELECT value_json FROM settings WHERE key = 'app'")
    if (!row) return this.defaultSettings()
    const parsed = safeJsonParse<AppSettings>(String(row.value_json), this.defaultSettings())
    const merged = deepMerge(
      this.defaultSettings() as unknown as Record<string, unknown>,
      parsed as unknown as Record<string, unknown>
    ) as unknown as AppSettings
    return this.normalizeSettings(merged)
  }

  private normalizeSettings(settings: AppSettings): AppSettings {
    const defaults = this.defaultSettings()
    if (!settings.github || typeof settings.github !== 'object') {
      settings.github = defaults.github
    }
    if (
      !settings.github.discovery ||
      typeof settings.github.discovery !== 'object' ||
      Array.isArray(settings.github.discovery)
    ) {
      settings.github.discovery = defaults.github.discovery
    }
    if (!settings.schedule || typeof settings.schedule !== 'object') {
      settings.schedule = defaults.schedule
    }
    if (!Array.isArray(settings.schedule.tasks)) {
      settings.schedule.tasks = defaults.schedule.tasks
    }
    if (!Number.isFinite(Number(settings.schedule.runHistoryRetentionDays))) {
      settings.schedule.runHistoryRetentionDays = defaults.schedule.runHistoryRetentionDays
    }
    if (!settings.reusablePool || typeof settings.reusablePool !== 'object') {
      settings.reusablePool = defaults.reusablePool
    }
    if (!settings.probeTimeouts || typeof settings.probeTimeouts !== 'object') {
      settings.probeTimeouts = defaults.probeTimeouts
    }
    settings.probeTimeouts = { ...defaults.probeTimeouts, ...settings.probeTimeouts }
    if (!settings.unlockTest || typeof settings.unlockTest !== 'object') {
      settings.unlockTest = defaults.unlockTest
    }
    settings.unlockTest = { ...defaults.unlockTest, ...settings.unlockTest }
    settings.geoip = { ...defaults.geoip, ...settings.geoip }
    settings.subscriptions = { ...defaults.subscriptions, ...(settings.subscriptions ?? {}) }
    settings.reusablePool = { ...defaults.reusablePool, ...settings.reusablePool }
    settings.export = { ...defaults.export, ...(settings.export ?? {}) }
    return settings
  }

  getPublicSettings(): Omit<AppSettings, 'subToken'> & {
    subTokenSet: boolean
    mihomo: { bin: string; configured: boolean; exists: boolean }
  } {
    const settings = this.getSettings()
    const { subToken: _subToken, telegram, github, ...rest } = settings
    return {
      ...rest,
      telegram: {
        ...telegram,
        botToken: undefined,
        botTokenSet: Boolean(telegram.botToken)
      },
      github: {
        ...github,
        token: undefined,
        tokenSet: Boolean(github.token)
      },
      mihomo: {
        bin: this.config.mihomoBin,
        configured: Boolean(this.config.mihomoBin),
        exists: Boolean(this.config.mihomoBin && fs.existsSync(this.config.mihomoBin))
      },
      subTokenSet: Boolean(_subToken)
    }
  }

  patchSettings(patch: Record<string, unknown>): AppSettings {
    const current = this.getSettings()
    const cleaned = sanitizePlainObject(patch) as Record<string, unknown>
    const filtered: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(cleaned)) {
      if (ALLOWED_SETTINGS_KEYS.has(key)) {
        filtered[key] = value
      }
    }
    const next = deepMerge(current as unknown as Record<string, unknown>, filtered) as unknown as AppSettings
    next.subToken = current.subToken
    next.auth.sessionTtlDays = this.clampInt(next.auth.sessionTtlDays, 1, 90, current.auth.sessionTtlDays)
    if (filtered.telegram && typeof filtered.telegram === 'object') {
      const telegramPatch = filtered.telegram as Record<string, unknown>
      if (!('botToken' in telegramPatch) || telegramPatch.botToken == null || telegramPatch.botToken === '') {
        next.telegram.botToken = current.telegram.botToken
      }
      next.telegram.botTokenSet = Boolean(next.telegram.botToken)
    }
    if (filtered.github && typeof filtered.github === 'object') {
      const githubPatch = filtered.github as Record<string, unknown>
      if (!('token' in githubPatch) || githubPatch.token == null || githubPatch.token === '') {
        next.github.token = current.github.token
      }
      next.github.apiBaseUrl = this.cleanUrl(next.github.apiBaseUrl, 'https://api.github.com')
      next.github.rawProxyPrefix = this.cleanUrl(next.github.rawProxyPrefix, '')
      next.github.discovery.searchDays = this.clampInt(next.github.discovery.searchDays, 1, 365, current.github.discovery.searchDays)
      next.github.discovery.maxRepos = this.clampInt(next.github.discovery.maxRepos, 1, 500, current.github.discovery.maxRepos)
      next.github.discovery.maxCandidates = this.clampInt(next.github.discovery.maxCandidates, 1, 1000, current.github.discovery.maxCandidates)
      next.github.discovery.maxAdditions = this.clampInt(next.github.discovery.maxAdditions, 1, 500, current.github.discovery.maxAdditions)
      next.github.discovery.concurrency = this.clampInt(next.github.discovery.concurrency, 1, 20, current.github.discovery.concurrency)
      next.github.tokenSet = Boolean(next.github.token)
    }
    if (filtered.unlockTest && typeof filtered.unlockTest === 'object') {
      next.unlockTest = {
        openai: this.cleanUrl(next.unlockTest.openai, current.unlockTest.openai),
        youtube: this.cleanUrl(next.unlockTest.youtube, current.unlockTest.youtube),
        netflix: this.cleanUrl(next.unlockTest.netflix, current.unlockTest.netflix),
        disney: this.cleanUrl(next.unlockTest.disney, current.unlockTest.disney)
      }
    }
    if (filtered.probeTimeouts && typeof filtered.probeTimeouts === 'object') {
      next.probeTimeouts = {
        aliveMs: this.clampInt(next.probeTimeouts.aliveMs, 1000, 300000, current.probeTimeouts.aliveMs),
        speedMs: this.clampInt(next.probeTimeouts.speedMs, 1000, 300000, current.probeTimeouts.speedMs),
        unlockMs: this.clampInt(next.probeTimeouts.unlockMs, 1000, 300000, current.probeTimeouts.unlockMs)
      }
    }
    if (filtered.subscriptions && typeof filtered.subscriptions === 'object') {
      next.subscriptions.autoDeleteFailedFetches = this.clampInt(
        next.subscriptions.autoDeleteFailedFetches,
        0,
        100,
        current.subscriptions.autoDeleteFailedFetches
      )
      next.subscriptions.maxNodesPerSource = this.clampInt(
        next.subscriptions.maxNodesPerSource,
        500,
        200000,
        current.subscriptions.maxNodesPerSource
      )
      next.subscriptions.maxNodesPerBatch = this.clampInt(
        next.subscriptions.maxNodesPerBatch,
        1000,
        500000,
        current.subscriptions.maxNodesPerBatch
      )
      next.subscriptions.truncateOverLimit = Boolean(next.subscriptions.truncateOverLimit)
    }
    if (filtered.reusablePool && typeof filtered.reusablePool === 'object') {
      next.reusablePool.maxPoolSize = this.clampInt(
        next.reusablePool.maxPoolSize,
        100,
        5000,
        current.reusablePool.maxPoolSize
      )
    }
    this.saveSettings(next)
    return next
  }

  private cleanUrl(value: unknown, fallback: string): string {
    const trimmed = String(value ?? '').trim()
    if (!trimmed) return fallback
    return trimmed.replace(/\/+$/, '')
  }

  private clampInt(value: unknown, min: number, max: number, fallback: number): number {
    const parsed = Number(value)
    if (!Number.isFinite(parsed)) return fallback
    return Math.min(max, Math.max(min, Math.floor(parsed)))
  }
  regenerateSubToken(): string {
    const settings = this.getSettings()
    settings.subToken = randomToken()
    this.saveSettings(settings)
    return settings.subToken
  }

  saveSettings(settings: AppSettings): void {
    this.db.run(
      `INSERT INTO settings (key, value_json, updated_at)
       VALUES ('app', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      [JSON.stringify(settings), nowIso()]
    )
  }

  clearCurrentNodes(): void {
    this.db.run('DELETE FROM nodes')
  }

  clearCurrentNodesForSource(sourceId: string): void {
    this.db.transaction(() => {
      const rows = this.db.all<Row>('SELECT id, source_ids_json FROM nodes')
      for (const row of rows) {
        const sourceIds = safeJsonParse<string[]>(String(row.source_ids_json), []).filter((item) => item !== sourceId)
        if (sourceIds.length === 0) {
          this.db.run('DELETE FROM nodes WHERE id = ?', [String(row.id)], false)
        } else {
          this.db.run(
            'UPDATE nodes SET source_ids_json = ?, updated_at = ? WHERE id = ?',
            [JSON.stringify(sourceIds), nowIso(), String(row.id)],
            false
          )
        }
      }
    })
  }

  listSources(): SourceEntity[] {
    const aliveCounts = new Map<string, number>()
    const speedCounts = new Map<string, number>()
    for (const row of this.db.all<Row>('SELECT source_ids_json, speed_qualified FROM nodes WHERE alive = 1')) {
      const sourceIds = safeJsonParse<string[]>(String(row.source_ids_json ?? '[]'), [])
      const isFast = fromIntBool(row.speed_qualified)
      for (const sid of sourceIds) {
        aliveCounts.set(sid, (aliveCounts.get(sid) ?? 0) + 1)
        if (isFast) speedCounts.set(sid, (speedCounts.get(sid) ?? 0) + 1)
      }
    }
    const reusableCounts = new Map<string, number>()
    for (const row of this.db.all<PoolRow>('SELECT node_json FROM node_pool WHERE keep_for_reprobe = 1')) {
      const node = safeJsonParse<Partial<NodeEntity>>(String(row.node_json ?? '{}'), {})
      if (!node.alive) continue
      for (const sid of node.sourceIds ?? []) {
        reusableCounts.set(sid, (reusableCounts.get(sid) ?? 0) + 1)
      }
    }
    return this.db
      .all<Row>('SELECT * FROM subscription_sources ORDER BY created_at DESC')
      .map((row) => {
        const source = this.mapSource(row)
        return {
          ...source,
          aliveCount: aliveCounts.get(source.id) ?? 0,
          speedCount: speedCounts.get(source.id) ?? 0,
          reusableCount: reusableCounts.get(source.id) ?? 0
        }
      })
  }

  getSource(id: string): SourceEntity | null {
    const row = this.db.get<Row>('SELECT * FROM subscription_sources WHERE id = ?', [id])
    return row ? this.mapSource(row) : null
  }

  getSourceByUrl(url: string): SourceEntity | null {
    const row = this.db.get<Row>('SELECT * FROM subscription_sources WHERE url = ?', [url])
    return row ? this.mapSource(row) : null
  }

  canonicalizeSourceUrl(id: string, url: string, originalUrl: string | null): SourceEntity | null {
    const source = this.getSource(id)
    if (!source) return null
    if (source.url === url && source.originalUrl === originalUrl) return source
    const existing = this.getSourceByUrl(url)
    if (existing && existing.id !== id) {
      this.deleteSource(id)
      return existing
    }
    this.db.run(
      'UPDATE subscription_sources SET url = ?, original_url = ?, updated_at = ? WHERE id = ?',
      [url, originalUrl, nowIso(), id]
    )
    return this.getSource(id)
  }

  upsertSource(input: {
    id?: string
    name?: string | null
    url: string
    originalUrl?: string | null
    valid: boolean
    nodeCount: number
    typeSummary: Record<string, number>
    lastError?: string | null
    autoDeleteFailedFetches?: number | null
    discoveredBy?: string | null
    contentSignature?: string | null
  }): SourceEntity {
    const now = nowIso()
    const existing = this.getSourceByUrl(input.url)
    const id = existing?.id ?? input.id ?? newId('sub')
    const failedFetchCount = input.valid ? 0 : (existing?.failedFetchCount ?? 0) + 1
    const lastSuccessAt = input.valid ? now : (existing?.lastSuccessAt ?? null)
    if (existing) {
      this.db.run(
        `UPDATE subscription_sources
         SET name = COALESCE(?, name),
             original_url = COALESCE(?, original_url),
             valid = ?,
             last_fetch_at = ?,
             last_error = ?,
             last_success_at = ?,
             failed_fetch_count = ?,
             auto_delete_failed_fetches = ?,
             discovered_by = COALESCE(?, discovered_by),
             content_signature = ?,
             node_count = ?,
             type_summary_json = ?,
             updated_at = ?
         WHERE id = ?`,
        [
          input.name ?? existing.name,
          input.originalUrl ?? existing.originalUrl,
          toIntBool(input.valid),
          now,
          input.lastError ?? null,
          lastSuccessAt,
          failedFetchCount,
          input.autoDeleteFailedFetches === undefined
            ? existing.autoDeleteFailedFetches
            : input.autoDeleteFailedFetches,
          input.discoveredBy ?? existing.discoveredBy,
          input.contentSignature === undefined ? existing.contentSignature : input.contentSignature,
          input.nodeCount,
          JSON.stringify(input.typeSummary),
          now,
          id
        ]
      )
    } else {
      this.db.run(
        `INSERT INTO subscription_sources
         (id, name, url, original_url, enabled, valid, last_fetch_at, last_error, last_success_at,
          failed_fetch_count, auto_delete_failed_fetches, discovered_by, content_signature, node_count, type_summary_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          input.name ?? null,
          input.url,
          input.originalUrl ?? null,
          toIntBool(input.valid),
          now,
          input.lastError ?? null,
          lastSuccessAt,
          failedFetchCount,
          input.autoDeleteFailedFetches ?? null,
          input.discoveredBy ?? null,
          input.contentSignature ?? null,
          input.nodeCount,
          JSON.stringify(input.typeSummary),
          now,
          now
        ]
      )
    }
    return this.getSource(id)!
  }

  updateSource(
    id: string,
    patch: { name?: string; url?: string; enabled?: boolean; autoDeleteFailedFetches?: number | null }
  ): SourceEntity | null {
    const source = this.getSource(id)
    if (!source) return null
    const nextUrl = patch.url ? patch.url.trim() : source.url
    this.db.run(
      `UPDATE subscription_sources
       SET name = ?,
           url = ?,
           enabled = ?,
           auto_delete_failed_fetches = ?,
           updated_at = ?
       WHERE id = ?`,
      [
        patch.name !== undefined ? (patch.name.trim() || null) : source.name,
        nextUrl,
        toIntBool(patch.enabled ?? source.enabled),
        patch.autoDeleteFailedFetches === undefined
          ? source.autoDeleteFailedFetches
          : patch.autoDeleteFailedFetches,
        nowIso(),
        id
      ]
    )
    return this.getSource(id)
  }

  deleteSourcesBatch(ids: string[]): number {
    let deleted = 0
    for (const id of ids) {
      if (this.deleteSource(id)) deleted += 1
    }
    return deleted
  }

  deleteSource(id: string): boolean {
    const source = this.getSource(id)
    if (!source) return false
    this.db.run('DELETE FROM subscription_sources WHERE id = ?', [id])
    this.clearCurrentNodesForSource(id)
    return true
  }

  deleteSourceIfExceededFailures(id: string): boolean {
    const source = this.getSource(id)
    if (!source) return false
    const threshold = source.autoDeleteFailedFetches ?? this.getSettings().subscriptions.autoDeleteFailedFetches
    if (threshold <= 0 || source.failedFetchCount < threshold) return false
    return this.deleteSource(id)
  }

  upsertNodes(sourceId: string, nodes: NormalizedNode[]): { rawNodes: number; uniqueNodes: number } {
    const now = nowIso()
    const inputCount = nodes.length
    const dedupedNodes = this.dedupeNormalizedNodes(nodes, this.getSettings().dedupe.defaultMode)
    const existingByFingerprint = new Map(
      this.db.all<Row>('SELECT * FROM nodes').map((row) => [String(row.fingerprint), row])
    )
    this.db.transaction(() => {
      for (const node of dedupedNodes) {
        const existing = existingByFingerprint.get(node.fingerprint)
        if (existing) {
          const sourceIds = safeJsonParse<string[]>(String(existing.source_ids_json), [])
          if (!sourceIds.includes(sourceId)) sourceIds.push(sourceId)
          this.db.run(
            `UPDATE nodes
             SET source_ids_json = ?,
                 raw_uri = COALESCE(raw_uri, ?),
                 clash_json = COALESCE(clash_json, ?),
                 updated_at = ?
             WHERE id = ?`,
            [
              JSON.stringify(sourceIds),
              node.rawUri ?? null,
              node.clash ? JSON.stringify(node.clash) : null,
              now,
              String(existing.id)
            ],
            false
          )
          existing.source_ids_json = JSON.stringify(sourceIds)
          existing.raw_uri = existing.raw_uri ?? node.rawUri ?? null
          existing.clash_json = existing.clash_json ?? (node.clash ? JSON.stringify(node.clash) : null)
          existing.updated_at = now
        } else {
          this.db.run(
            `INSERT INTO nodes
             (id, fingerprint, source_ids_json, protocol, original_name, display_name, raw_uri, clash_json,
              server, port, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              node.id,
              node.fingerprint,
              JSON.stringify([sourceId]),
              node.protocol,
              node.originalName,
              node.displayName,
              node.rawUri ?? null,
              node.clash ? JSON.stringify(node.clash) : null,
              node.server,
              node.port,
              now,
              now
            ],
            false
          )
          existingByFingerprint.set(node.fingerprint, {
            id: node.id,
            fingerprint: node.fingerprint,
            source_ids_json: JSON.stringify([sourceId]),
            raw_uri: node.rawUri ?? null,
            clash_json: node.clash ? JSON.stringify(node.clash) : null,
            updated_at: now
          })
        }
      }
    })
    return {
      rawNodes: inputCount,
      uniqueNodes: Number(this.db.get<Row>('SELECT COUNT(*) AS c FROM nodes')?.c ?? 0)
    }
  }

  listNodes(filters: NodeFilters): PageResult<NodeEntity> {
    const where: string[] = []
    const params: Array<string | number | null> = []
    if (filters.alive != null) {
      where.push('alive = ?')
      params.push(toIntBool(filters.alive))
    }
    if (filters.protocol) {
      where.push('protocol = ?')
      params.push(filters.protocol)
    }
    if (filters.country) {
      where.push('country_code = ?')
      params.push(filters.country.toUpperCase())
    }
    if (filters.minSpeedMBps != null) {
      where.push('speed_bps >= ?')
      params.push(Math.round(filters.minSpeedMBps * 1024 * 1024))
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
    const sortCols: Record<string, string> = {
      alive: 'alive', speed_bps: 'speed_bps', latency_ms: 'latency_ms',
      country_code: 'country_code', protocol: 'protocol', display_name: 'display_name',
      created_at: 'created_at'
    }
    const sort = filters.sort && sortCols[filters.sort] ? sortCols[filters.sort] : null
    const orderDir = filters.order === 'asc' ? 'ASC' : 'DESC'
    const orderSql = sort
      ? `ORDER BY ${sort} ${orderDir}, created_at DESC`
      : `ORDER BY alive DESC, speed_bps DESC, latency_ms ASC, created_at DESC`
    if (!filters.unlock) {
      const total = Number(this.db.get<Row>(`SELECT COUNT(*) AS c FROM nodes ${whereSql}`, params)?.c ?? 0)
      const rows = this.db.all<Row>(
        `SELECT * FROM nodes ${whereSql} ${orderSql} LIMIT ? OFFSET ?`,
        [...params, filters.pageSize, (filters.page - 1) * filters.pageSize]
      )
      return {
        items: rows.map((row) => this.mapNode(row)),
        page: filters.page,
        pageSize: filters.pageSize,
        total
      }
    }
    const rawRows = this.db.all<Row>(
      `SELECT * FROM nodes ${whereSql} ${orderSql}`,
      params
    )
    let items = rawRows.map((row) => this.mapNode(row))
    if (filters.unlock) {
      items = items.filter((item) => item.unlock[filters.unlock as keyof UnlockMap]?.available)
    }
    const total = items.length
    const start = (filters.page - 1) * filters.pageSize
    items = items.slice(start, start + filters.pageSize)
    return {
      items,
      page: filters.page,
      pageSize: filters.pageSize,
      total
    }
  }

  getNode(id: string): NodeEntity | null {
    const row = this.db.get<Row>('SELECT * FROM nodes WHERE id = ?', [id])
    return row ? this.mapNode(row) : null
  }

  getAllNodes(): NodeEntity[] {
    return this.db.all<Row>('SELECT * FROM nodes').map((row) => this.mapNode(row))
  }

  exportNodes(filters: Omit<NodeFilters, 'page' | 'pageSize'>): NodeEntity[] {
    return this.listNodes({ ...filters, page: 1, pageSize: 99999 }).items
  }

  exportReusableNodes(filters: Omit<PoolFilters, 'page' | 'pageSize'>): ReusableNodeEntity[] {
    return this.listReusableNodes({ ...filters, page: 1, pageSize: 99999 }).items
  }

  getAliveNodes(): NodeEntity[] {
    return this.db
      .all<Row>('SELECT * FROM nodes WHERE alive = 1 ORDER BY latency_ms ASC, created_at DESC')
      .map((row) => this.mapNode(row))
  }

  listReusableNodes(filters: PoolFilters): PageResult<ReusableNodeEntity> {
    const rows = this.db.all<PoolRow>('SELECT * FROM node_pool')
    let items = rows.map((row) => this.mapReusableNode(row))
    if (filters.keepForReprobe != null) {
      items = items.filter((item) => item.keepForReprobe === filters.keepForReprobe)
    }
    if (filters.country) {
      items = items.filter((item) => item.countryCode === filters.country!.toUpperCase())
    }
    items = this.sortReusableNodes(items, filters.sort, filters.order)
    const total = items.length
    const start = (filters.page - 1) * filters.pageSize
    items = items.slice(start, start + filters.pageSize)
    return {
      items,
      page: filters.page,
      pageSize: filters.pageSize,
      total
    }
  }

  getReusableNodes(): ReusableNodeEntity[] {
    return this.db
      .all<PoolRow>('SELECT * FROM node_pool WHERE keep_for_reprobe = 1 ORDER BY quality_score DESC, updated_at DESC')
      .map((row) => this.mapReusableNode(row))
      .filter((item) => item.alive)
      .filter((item) => securityRiskOf(item) !== 'suspicious')
  }

  getReusableNode(id: string): ReusableNodeEntity | null {
    const row = this.db.get<PoolRow>('SELECT * FROM node_pool WHERE id = ?', [id])
    return row ? this.mapReusableNode(row) : null
  }

  getReusableNodeByFingerprint(fingerprint: string): ReusableNodeEntity | null {
    const row = this.db.get<PoolRow>('SELECT * FROM node_pool WHERE fingerprint = ?', [fingerprint])
    return row ? this.mapReusableNode(row) : null
  }

  deleteCurrentNodeOnly(id: string): boolean {
    const node = this.getNode(id)
    if (!node) return false
    this.db.run('DELETE FROM nodes WHERE id = ?', [id])
    return true
  }

  deleteNode(id: string): boolean {
    return this.deleteCurrentNodeOnly(id)
  }

  deleteDeadNode(id: string): boolean {
    const node = this.getNode(id)
    if (!node) return false
    if (node.alive) return false
    return this.deleteNode(id)
  }

  updateNodeProbe(
    id: string,
    patch: Partial<{
      displayName: string
      alive: boolean
      latencyMs: number | null
      speedBps: number | null
      speedQualified: boolean
      security: SecurityCheck
      countryCode: string | null
      countryName: string | null
      exitIp: string | null
      unlock: UnlockMap
      lastTestedAt: string
    }>
  ): NodeEntity | null {
    const node = this.getNode(id)
    if (!node) return null
    this.db.run(
      `UPDATE nodes
       SET display_name = ?,
           alive = ?,
           latency_ms = ?,
           speed_bps = ?,
           speed_qualified = ?,
           security_json = ?,
           country_code = ?,
           country_name = ?,
           exit_ip = ?,
           unlock_json = ?,
           last_tested_at = ?,
           updated_at = ?
       WHERE id = ?`,
      [
        patch.displayName ?? node.displayName,
        toIntBool(patch.alive ?? node.alive),
        patch.latencyMs === undefined ? node.latencyMs : patch.latencyMs,
        patch.speedBps === undefined ? node.speedBps : patch.speedBps,
        toIntBool(patch.speedQualified ?? node.speedQualified),
        JSON.stringify(patch.security ?? node.security),
        patch.countryCode === undefined ? node.countryCode : patch.countryCode,
        patch.countryName === undefined ? node.countryName : patch.countryName,
        patch.exitIp === undefined ? node.exitIp : patch.exitIp,
        JSON.stringify(patch.unlock ?? node.unlock),
        patch.lastTestedAt ?? node.lastTestedAt,
        nowIso(),
        id
      ]
    )
    const updated = this.getNode(id)
    if (updated && this.affectsReusableQuality(patch)) this.considerReusableNode(updated, patch)
    return updated
  }

  recordPoolAliveFailure(poolId: string): ReusableNodeEntity | null {
    const row = this.db.get<PoolRow>('SELECT * FROM node_pool WHERE id = ?', [poolId])
    if (!row) return null
    const current = this.mapReusableNode(row)
    const currentNode = this.extractReusableNode(current)
    // Preserve historical speed/latency/unlock metadata while marking current liveness false
    const nextNode: NodeEntity = {
      ...currentNode,
      alive: false,
      lastTestedAt: nowIso(),
      updatedAt: nowIso()
    }
    const decision = this.buildReuseDecision(nextNode, undefined, current)
    if (decision.removeFromPool) {
      this.deleteReusableNode(poolId)
      return null
    }
    return this.upsertReusableNode(nextNode, decision)
  }

  updateReusableNodeProbe(
    id: string,
    patch: Partial<{
      node: Partial<NodeEntity>
      keepForReprobe: boolean
      qualityScore: number
      successStreak: number
      failStreak: number
      poolReason: string | null
      nextRecheckAt: string | null
    }>
  ): ReusableNodeEntity | null {
    const row = this.db.get<PoolRow>('SELECT * FROM node_pool WHERE id = ?', [id])
    if (!row) return null
    const current = this.mapReusableNode(row)
    const currentNode = this.extractReusableNode(current)
    const nextNode = patch.node ? this.mergeNode(currentNode, patch.node) : currentNode
    const override = {
      keepForReprobe: patch.keepForReprobe,
      qualityScore: patch.qualityScore,
      successStreak:
        patch.successStreak ?? (patch.node && !('alive' in patch.node) ? current.successStreak : undefined),
      failStreak: patch.failStreak ?? (patch.node && !('alive' in patch.node) ? current.failStreak : undefined),
      aliveFailStreak: patch.node && !('alive' in patch.node) ? current.aliveFailStreak : undefined,
      speedFailStreak:
        patch.node && !('speedBps' in patch.node) && !('speedQualified' in patch.node)
          ? current.speedFailStreak
          : undefined,
      latencyFailStreak:
        patch.node && !('latencyMs' in patch.node) ? current.latencyFailStreak : undefined,
      poolReason: patch.poolReason,
      nextRecheckAt: patch.nextRecheckAt
    }
    const hasOverride = Object.values(override).some((value) => value !== undefined)
    const preserveDecision = !hasOverride && !this.affectsReusableQuality(patch.node ?? {})
    const decision = preserveDecision
      ? {
          keepForReprobe: current.keepForReprobe,
          qualityScore: current.qualityScore,
          successStreak: current.successStreak,
          failStreak: current.failStreak,
          aliveFailStreak: current.aliveFailStreak,
          speedFailStreak: current.speedFailStreak,
          latencyFailStreak: current.latencyFailStreak,
          poolReason: current.poolReason,
          nextRecheckAt: current.nextRecheckAt
        }
      : this.buildReuseDecision(nextNode, override, current)
    if (decision.removeFromPool) {
      this.deleteReusableNode(id)
      return null
    }
    this.upsertReusableNode(nextNode, decision)
    return this.getReusableNode(id)
  }

  getProbeCandidates(filters: ProbeCandidateFilters = {}): ProbeCandidate[] {
    const now = nowIso()
    const current = this.getAllNodes().map((node) => ({
      origin: 'current' as const,
      node
    }))
    const pool = this.db
      .all<PoolRow>('SELECT * FROM node_pool ORDER BY quality_score DESC, updated_at DESC')
      .filter((row) => {
        if (!fromIntBool(row.keep_for_reprobe)) return false
        if (filters.includeAllPool) return true
        return row.next_recheck_at == null || String(row.next_recheck_at) <= now
      })
      .map((row) => {
        const reusable = this.mapReusableNode(row)
        return {
          origin: 'pool' as const,
          node: reusable,
          poolId: reusable.poolId
        }
      })
    const merged = this.mergeProbeCandidates([...current, ...pool])
    return filters.aliveOnly ? merged.filter((candidate) => candidate.node.alive) : merged
  }

  getExportNodes(): NodeEntity[] {
    return this.mergeNodesByFingerprint([
      ...this.getAllNodes(),
      ...this.getReusableNodes().map((entry) => this.extractReusableNode(entry))
    ])
  }

  getReusableCount(): number {
    return this.getReusableNodes().length
  }

  deleteReusableNode(id: string): boolean {
    const row = this.db.get<Row>('SELECT id FROM node_pool WHERE id = ?', [id])
    if (!row) return false
    this.db.run('DELETE FROM node_pool WHERE id = ?', [id])
    return true
  }

  pinReusableNode(id: string, keepForReprobe: boolean): ReusableNodeEntity | null {
    const row = this.db.get<PoolRow>('SELECT * FROM node_pool WHERE id = ?', [id])
    if (!row) return null
    const entry = this.mapReusableNode(row)
    const decision: ReuseDecision = {
      keepForReprobe,
      qualityScore: entry.qualityScore,
      successStreak: entry.successStreak,
      failStreak: entry.failStreak,
      aliveFailStreak: entry.aliveFailStreak,
      speedFailStreak: entry.speedFailStreak,
      latencyFailStreak: entry.latencyFailStreak,
      poolReason: keepForReprobe ? entry.poolReason ?? 'manual_pin' : 'manual_unpin',
      nextRecheckAt: keepForReprobe ? entry.nextRecheckAt : null
    }
    this.upsertReusableNode(entry, decision)
    return this.getReusableNode(id)
  }

  upsertReusableNode(node: NodeEntity, override?: Partial<ReuseDecision>): ReusableNodeEntity | null {
    const plainNode = this.plainNode(node)
    let existing = this.getReusableNodeByFingerprint(plainNode.fingerprint)
    if (!plainNode.alive && !existing) {
      return null
    }
    if (!existing) {
      const duplicate = this.findReusableDuplicate(plainNode, this.getSettings().dedupe.defaultMode)
      if (duplicate) {
        const keep = this.pickBetterNode(this.extractReusableNode(duplicate), plainNode)
        if (keep.id === duplicate.id) return duplicate
        this.deleteReusableNode(duplicate.poolId)
        existing = null
      }
    }
    const decision = this.buildReuseDecision(plainNode, override, existing ?? undefined)
    if (decision.removeFromPool) {
      if (existing) this.deleteReusableNode(existing.poolId)
      return null
    }
    if (!decision.keepForReprobe && !existing) return null
    const now = nowIso()
    const id = existing?.poolId ?? newId('pool')
    this.db.run(
      `INSERT INTO node_pool
       (id, fingerprint, node_json, quality_score, success_streak, fail_streak,
        alive_fail_streak, speed_fail_streak, latency_fail_streak,
        keep_for_reprobe, pool_reason, last_pool_at, next_recheck_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(fingerprint) DO UPDATE SET
         node_json = excluded.node_json,
         quality_score = excluded.quality_score,
         success_streak = excluded.success_streak,
         fail_streak = excluded.fail_streak,
         alive_fail_streak = excluded.alive_fail_streak,
         speed_fail_streak = excluded.speed_fail_streak,
         latency_fail_streak = excluded.latency_fail_streak,
         keep_for_reprobe = excluded.keep_for_reprobe,
         pool_reason = excluded.pool_reason,
         last_pool_at = excluded.last_pool_at,
         next_recheck_at = excluded.next_recheck_at,
         updated_at = excluded.updated_at`,
      [
        id,
        plainNode.fingerprint,
        JSON.stringify(plainNode),
        decision.qualityScore,
        decision.successStreak,
        decision.failStreak,
        decision.aliveFailStreak,
        decision.speedFailStreak,
        decision.latencyFailStreak,
        toIntBool(decision.keepForReprobe),
        decision.poolReason,
        now,
        decision.nextRecheckAt,
        existing?.createdAt ?? now,
        now
      ]
    )
    this.trimReusablePool()
    return this.getReusableNodeByFingerprint(node.fingerprint)
  }

  private considerReusableNode(node: NodeEntity, patch: Partial<NodeEntity> = {}): void {
    const existing = this.getReusableNodeByFingerprint(node.fingerprint)
    if (!node.alive) {
      if (existing) this.recordPoolAliveFailure(existing.poolId)
      return
    }
    const override = existing
      ? {
          successStreak: !('alive' in patch) ? existing.successStreak : undefined,
          failStreak:
            !('alive' in patch) &&
            !('speedBps' in patch) &&
            !('speedQualified' in patch) &&
            !('latencyMs' in patch) &&
            !('unlock' in patch)
              ? existing.failStreak
              : undefined,
          aliveFailStreak: !('alive' in patch) ? existing.aliveFailStreak : undefined,
          speedFailStreak:
            !('speedBps' in patch) && !('speedQualified' in patch) ? existing.speedFailStreak : undefined,
          latencyFailStreak: !('latencyMs' in patch) ? existing.latencyFailStreak : undefined
        }
      : undefined
    const decision = this.buildReuseDecision(node, override, existing ?? undefined)
    if (!decision.keepForReprobe && !existing) return
    this.upsertReusableNode(node, decision)
  }

  private findReusableDuplicate(node: NodeEntity, mode: DedupeMode): ReusableNodeEntity | null {
    if (mode === 'normalized_config') return null
    const key = this.dedupeKey(node, mode)
    const rows = this.db.all<PoolRow>('SELECT * FROM node_pool')
    for (const row of rows) {
      const entry = this.mapReusableNode(row)
      if (this.dedupeKey(this.extractReusableNode(entry), mode) === key) return entry
    }
    return null
  }

  private buildReuseDecision(
    node: NodeEntity,
    override: Partial<ReuseDecision> | undefined,
    existing?: ReusableNodeEntity
  ): ReuseDecision {
    const settings = this.getSettings().reusablePool
    const unlockCount = Object.values(node.unlock).filter((item) => item?.available).length
    const unlockBonus =
      (node.unlock.openai?.available ? 240 : 0) +
      (node.unlock.netflix?.available ? 260 : 0) +
      (node.unlock.disney?.available ? 200 : 0) +
      (node.unlock.youtube?.available ? 140 : 0)
    const speedMBps = node.speedMBps ?? 0
    const latency = node.latencyMs ?? 9999
    const alive = node.alive
    const risk = securityRiskOf(node)
    const suspicious = risk === 'suspicious'
    const speedMeasured = node.speedBps != null && node.speedBps > 0
    const speedFloorOk = !speedMeasured || speedMBps >= settings.absoluteMinSpeedMBps
    const speedOk = !suspicious && speedFloorOk && (node.speedQualified || speedMBps >= settings.minSpeedMBps)
    const latencyOk = node.latencyMs == null || node.latencyMs <= settings.maxLatencyMs

    const aliveFailStreak = override?.aliveFailStreak ?? (alive ? 0 : (existing?.aliveFailStreak ?? 0) + 1)
    const speedFailStreak = override?.speedFailStreak ?? (
      !alive
        ? (existing?.speedFailStreak ?? 0)
        : speedOk
          ? 0
          : speedMeasured && !speedFloorOk
            ? (existing?.speedFailStreak ?? 0) + 1
            : (existing?.speedFailStreak ?? 0)
    )
    const latencyFailStreak = override?.latencyFailStreak ?? (
      !alive ? (existing?.latencyFailStreak ?? 0) : latencyOk ? 0 : (existing?.latencyFailStreak ?? 0) + 1
    )

    const priorSuccess = existing?.successStreak ?? 0
    const successStreak = override?.successStreak ?? (alive ? priorSuccess + 1 : 0)

    const speedScore = Math.round(Math.min(1200, Math.log1p(speedMBps) * 320))
    const latencyScore = node.latencyMs != null ? Math.max(0, Math.round(350 - latency * 0.35)) : 0
    const stabilityScore = Math.min(300, successStreak * 35) - aliveFailStreak * 180
    const securityScore = risk === 'safe' ? 60 : suspicious ? -2000 : 0
    const baseScore = Math.round(
      (alive ? 400 : 0) +
        speedScore +
        unlockBonus +
        latencyScore +
        stabilityScore +
        securityScore
    )

    // Multi-channel admission: fast OR valuable streaming unlock OR low-latency reliable
    const isUnlockGem = unlockCount >= 1 && (speedFloorOk || !speedMeasured) && (node.latencyMs == null || latency <= settings.maxLatencyMs * 1.5)
    const isLowLatencyReliable = node.latencyMs != null && latency <= Math.min(300, settings.maxLatencyMs) && speedFloorOk && baseScore >= 750
    const shouldKeepByQuality = alive && !suspicious && (speedOk || isUnlockGem || isLowLatencyReliable)

    const failStreak = override?.failStreak ?? (shouldKeepByQuality ? 0 : (existing?.failStreak ?? 0) + 1)

    // Grant extra grace retries for high-value unlocked, high-speed, or long-proven nodes
    const graceBonus = (unlockCount >= 2 || speedMBps >= 10 || priorSuccess >= 5) ? 2 : unlockCount >= 1 ? 1 : 0
    const aliveLimit = settings.removeAfterAliveFailures > 0 ? settings.removeAfterAliveFailures + graceBonus : 0
    const speedLimit = settings.removeAfterSpeedFailures > 0 ? settings.removeAfterSpeedFailures + (unlockCount > 0 ? 2 : 0) : 0
    const latencyLimit = settings.removeAfterLatencyFailures > 0 ? settings.removeAfterLatencyFailures + (unlockCount > 0 ? 2 : 0) : 0

    const removeByAlive = aliveLimit > 0 && aliveFailStreak >= aliveLimit
    const removeBySpeed = speedLimit > 0 && alive && speedMeasured && !speedFloorOk && unlockCount === 0 && speedFailStreak >= speedLimit
    const removeByLatency = latencyLimit > 0 && alive && node.latencyMs != null && latency > settings.maxLatencyMs && unlockCount === 0 && speedMBps < settings.minSpeedMBps && latencyFailStreak >= latencyLimit
    const removeFromPool = Boolean(existing && (suspicious || removeByAlive || removeBySpeed || removeByLatency))

    const shouldKeepByHistory = Boolean(existing?.keepForReprobe && !removeFromPool)
    const keepForReprobe = removeFromPool
      ? false
      : override?.keepForReprobe ?? (shouldKeepByQuality || shouldKeepByHistory)
    const qualityScore = override?.qualityScore ?? baseScore
    const nextRecheckAt =
      override?.nextRecheckAt ??
      this.recheckAfterFromScore(qualityScore, alive, aliveFailStreak, speedMBps, latency, unlockCount, keepForReprobe)
    const unlockPlatforms = Object.entries(node.unlock)
      .filter(([, v]) => v?.available)
      .map(([k]) => k)
    const poolReason =
      override?.poolReason ??
      this.describeReuseReason(alive, speedMBps, latency, unlockCount, keepForReprobe, existing, {
        removeByAlive,
        removeBySpeed,
        removeByLatency
      }, unlockPlatforms)
    return {
      keepForReprobe,
      qualityScore,
      successStreak,
      failStreak,
      aliveFailStreak,
      speedFailStreak,
      latencyFailStreak,
      nextRecheckAt,
      poolReason,
      removeFromPool
    }
  }

  private recheckAfterFromScore(
    qualityScore: number,
    alive: boolean,
    aliveFailStreak: number,
    speedMBps: number,
    latency: number,
    unlockCount: number,
    keepForReprobe: boolean
  ): string | null {
    if (!keepForReprobe) return null
    const now = Date.now()
    const hours = !alive
      ? (aliveFailStreak <= 1 ? 2 : aliveFailStreak === 2 ? 6 : 12)
      : speedMBps >= 10 || unlockCount >= 2
        ? 6
        : speedMBps >= 3 || latency <= 250 || unlockCount >= 1 || qualityScore >= 750
          ? 16
          : 36
    return new Date(now + hours * 60 * 60 * 1000).toISOString()
  }

  private describeReuseReason(
    alive: boolean,
    speedMBps: number,
    latency: number,
    unlockCount: number,
    keepForReprobe: boolean,
    existing?: ReusableNodeEntity,
    removal: { removeByAlive: boolean; removeBySpeed: boolean; removeByLatency: boolean } = {
      removeByAlive: false,
      removeBySpeed: false,
      removeByLatency: false
    },
    unlockPlatforms: string[] = []
  ): string | null {
    if (removal.removeByAlive) return 'removed_alive_failures'
    if (removal.removeBySpeed) return 'removed_speed_failures'
    if (removal.removeByLatency) return 'removed_latency_failures'
    if (!keepForReprobe) {
      if (existing?.keepForReprobe) return 'temporary_recheck'
      return null
    }
    const reasons: string[] = []
    if (speedMBps >= 10) reasons.push('speed_10mbps_plus')
    else if (speedMBps >= 3) reasons.push('speed_3mbps_plus')
    if (latency <= 250) reasons.push('low_latency')
    for (const p of unlockPlatforms) {
      reasons.push(`unlock_${p}`)
    }
    if (reasons.length === 0) {
      reasons.push(alive ? 'alive_recheck' : 'history_recheck')
    }
    return reasons.join('|')
  }

  private trimReusablePool(): void {
    const limit = Math.max(100, this.getSettings().reusablePool.maxPoolSize || 1200)
    const count = Number(this.db.get<Row>('SELECT COUNT(*) AS c FROM node_pool')?.c ?? 0)
    if (count <= limit) return
    const rows = this.db.all<Row>(
      'SELECT id FROM node_pool ORDER BY quality_score ASC, updated_at ASC LIMIT ?',
      [count - limit]
    )
    this.db.transaction(() => {
      for (const row of rows) {
        this.db.run('DELETE FROM node_pool WHERE id = ?', [String(row.id)], false)
      }
    })
  }

  private pruneDeadCurrentNodes(): void {
    this.db.run('DELETE FROM nodes WHERE alive = 0 AND last_tested_at IS NOT NULL')
  }

  private sortReusableNodes(
    items: ReusableNodeEntity[],
    sort: string | undefined,
    order: 'asc' | 'desc' | undefined
  ): ReusableNodeEntity[] {
    const sortKey = sort ?? 'quality_score'
    const direction = order === 'asc' ? 1 : -1
    const valueOf = (node: ReusableNodeEntity): string | number | null => {
      if (sortKey === 'alive') return node.alive ? 1 : 0
      if (sortKey === 'speed_bps') return node.speedBps
      if (sortKey === 'latency_ms') return node.latencyMs
      if (sortKey === 'success_streak') return node.successStreak
      if (sortKey === 'fail_streak') return node.failStreak
      if (sortKey === 'country_code') return node.countryCode ?? ''
      if (sortKey === 'updated_at') return node.poolUpdatedAt
      return node.qualityScore
    }
    return [...items].sort((a, b) => {
      const av = valueOf(a)
      const bv = valueOf(b)
      if (av == null && bv == null) return b.poolUpdatedAt.localeCompare(a.poolUpdatedAt)
      if (av == null) return 1
      if (bv == null) return -1
      const primary = typeof av === 'string' || typeof bv === 'string'
        ? String(av).localeCompare(String(bv), 'zh-CN') * direction
        : (Number(av) - Number(bv)) * direction
      return primary || b.poolUpdatedAt.localeCompare(a.poolUpdatedAt)
    })
  }

  private mergeProbeCandidates(candidates: ProbeCandidate[]): ProbeCandidate[] {
    const best = new Map<string, ProbeCandidate>()
    for (const candidate of candidates) {
      const key = candidate.node.fingerprint
      const current = best.get(key)
      if (!current) {
        best.set(key, candidate)
        continue
      }
      if (current.origin === 'pool' && candidate.origin === 'current') {
        best.set(key, candidate)
        continue
      }
      if (current.origin === candidate.origin) {
        const currentScore = this.candidateScore(current)
        const nextScore = this.candidateScore(candidate)
        if (nextScore > currentScore) best.set(key, candidate)
      }
    }
    return [...best.values()]
  }

  private mergeNodesByFingerprint(nodes: NodeEntity[]): NodeEntity[] {
    const best = new Map<string, NodeEntity>()
    for (const node of nodes) {
      const current = best.get(node.fingerprint)
      if (!current || this.nodeScore(node) > this.nodeScore(current)) {
        best.set(node.fingerprint, node)
      }
    }
    return [...best.values()]
  }

  private candidateScore(candidate: ProbeCandidate): number {
    return candidate.origin === 'current'
      ? this.nodeScore(candidate.node) + 50
      : this.nodeScore(candidate.node)
  }

  private nodeScore(node: NodeEntity): number {
    const unlockCount = Object.values(node.unlock).filter((item) => item?.available).length
    return Math.round(
      (node.alive ? 500 : 0) +
        (node.speedMBps ?? 0) * 120 +
        unlockCount * 180 -
        (node.latencyMs ?? 9999) / 4
    )
  }

  dedupe(mode: DedupeMode): { before: number; after: number; removed: number } {
    const nodes = this.getAllNodes()
    const before = nodes.length
    const seen = new Map<string, NodeEntity>()
    const removeIds: string[] = []
    for (const node of nodes) {
      const key = this.dedupeKey(node, mode)
      const previous = seen.get(key)
      if (!previous) {
        seen.set(key, node)
        continue
      }
      const keep = this.pickBetterNode(previous, node)
      const drop = keep.id === previous.id ? node : previous
      seen.set(key, keep)
      removeIds.push(drop.id)
    }
    this.db.transaction(() => {
      for (const id of removeIds) {
        this.db.run('DELETE FROM nodes WHERE id = ?', [id], false)
      }
    })
    const after = Number(this.db.get<Row>('SELECT COUNT(*) AS c FROM nodes')?.c ?? 0)
    return { before, after, removed: before - after }
  }

  createRun(type: RunType, params: Record<string, unknown>): TestRunEntity {
    const id = newId('run')
    const now = nowIso()
    this.db.run(
      `INSERT INTO test_runs
       (id, type, status, params_json, stats_json, created_at)
       VALUES (?, ?, 'queued', ?, '{}', ?)`,
      [id, type, JSON.stringify(params), now]
    )
    this.pruneRuns()
    this.pruneRunsByAge(this.getSettings().schedule.runHistoryRetentionDays)
    return this.getRun(id)!
  }

  updateRun(
    id: string,
    patch: Partial<{
      status: RunStatus
      progress: RunProgress | null
      stats: Record<string, unknown>
      error: string | null
      startedAt: string | null
      finishedAt: string | null
    }>
  ): void {
    const run = this.getRun(id)
    if (!run) return
    this.db.run(
      `UPDATE test_runs
       SET status = ?,
           progress_json = ?,
           stats_json = ?,
           error = ?,
           started_at = ?,
           finished_at = ?
       WHERE id = ?`,
      [
        patch.status ?? run.status,
        patch.progress === undefined ? JSON.stringify(run.progress) : JSON.stringify(patch.progress),
        JSON.stringify(patch.stats ?? run.stats),
        patch.error === undefined ? run.error : patch.error,
        patch.startedAt === undefined ? run.startedAt : patch.startedAt,
        patch.finishedAt === undefined ? run.finishedAt : patch.finishedAt,
        id
      ]
    )
  }

  listRuns(page: number, pageSize: number): PageResult<TestRunEntity> {
    const total = Number(this.db.get<Row>('SELECT COUNT(*) AS c FROM test_runs')?.c ?? 0)
    const rows = this.db.all<Row>(
      'SELECT * FROM test_runs ORDER BY created_at DESC LIMIT ? OFFSET ?',
      [pageSize, (page - 1) * pageSize]
    )
    return {
      items: rows.map((row) => this.mapRun(row)),
      page,
      pageSize,
      total
    }
  }

  getRun(id: string): TestRunEntity | null {
    const row = this.db.get<Row>('SELECT * FROM test_runs WHERE id = ?', [id])
    return row ? this.mapRun(row) : null
  }

  clearRunHistory(): number {
    const row = this.db.get<Row>(
      "SELECT COUNT(*) AS c FROM test_runs WHERE status IN ('success', 'failed', 'cancelled')"
    )
    this.db.run("DELETE FROM test_runs WHERE status IN ('success', 'failed', 'cancelled')")
    return Number(row?.c ?? 0)
  }

  pruneRunsByAge(days: number): number {
    const retentionDays = Math.max(0, Math.floor(Number(days) || 0))
    if (retentionDays <= 0) return 0
    const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString()
    const row = this.db.get<Row>(
      "SELECT COUNT(*) AS c FROM test_runs WHERE status IN ('success', 'failed', 'cancelled') AND created_at < ?",
      [cutoff]
    )
    this.db.run(
      "DELETE FROM test_runs WHERE status IN ('success', 'failed', 'cancelled') AND created_at < ?",
      [cutoff]
    )
    return Number(row?.c ?? 0)
  }

  private pruneRuns(limit = 500): void {
    const rows = this.db.all<Row>(
      'SELECT id FROM test_runs ORDER BY created_at DESC LIMIT -1 OFFSET ?',
      [limit]
    )
    if (!rows.length) return
    this.db.transaction(() => {
      for (const row of rows) {
        this.db.run('DELETE FROM test_runs WHERE id = ?', [String(row.id)], false)
      }
    })
  }

  upsertArtifact(input: {
    key: string
    title: string
    format: 'clash' | 'v2ray'
    filePath: string
    publicPath: string
    nodeCount: number
    token: string
  }): ArtifactEntity {
    const id = newId('art')
    const now = nowIso()
    this.db.run(
      `INSERT INTO artifacts (id, key, title, format, file_path, public_path, node_count, token, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         title = excluded.title,
         format = excluded.format,
         file_path = excluded.file_path,
         public_path = excluded.public_path,
         node_count = excluded.node_count,
         token = excluded.token,
         updated_at = excluded.updated_at`,
      [
        id,
        input.key,
        input.title,
        input.format,
        input.filePath,
        input.publicPath,
        input.nodeCount,
        input.token,
        now
      ]
    )
    return this.getArtifactByKey(input.key)!
  }

  listArtifacts(): ArtifactEntity[] {
    return this.db
      .all<Row>('SELECT * FROM artifacts ORDER BY key ASC')
      .map((row) => this.mapArtifact(row))
  }

  getArtifactByKey(key: string): ArtifactEntity | null {
    const row = this.db.get<Row>('SELECT * FROM artifacts WHERE key = ?', [key])
    return row ? this.mapArtifact(row) : null
  }

  getArtifactByPublicPath(publicPath: string): ArtifactEntity | null {
    const row = this.db.get<Row>('SELECT * FROM artifacts WHERE public_path = ?', [publicPath])
    return row ? this.mapArtifact(row) : null
  }

  // ==================== 订阅分发管理 ====================

  listShares(): SubscriptionShareEntity[] {
    return this.db
      .all<Row>('SELECT * FROM subscription_shares ORDER BY created_at DESC')
      .map((row) => this.mapShare(row))
  }

  getShare(id: string): SubscriptionShareEntity | null {
    const row = this.db.get<Row>('SELECT * FROM subscription_shares WHERE id = ?', [id])
    return row ? this.mapShare(row) : null
  }

  getShareByToken(token: string): SubscriptionShareEntity | null {
    const row = this.db.get<Row>('SELECT * FROM subscription_shares WHERE token = ?', [token])
    return row ? this.mapShare(row) : null
  }

  createShare(input: {
    name: string
    targetType: ShareTargetType
    smartTemplate?: boolean
    maxNodes?: number | null
    enabled?: boolean
    expiresAt?: string | null
    maxAccessCount?: number | null
    note?: string | null
  }): SubscriptionShareEntity {
    const id = newId('shr')
    const token = randomToken()
    const now = nowIso()
    this.db.run(
      `INSERT INTO subscription_shares
       (id, name, token, target_type, smart_template, max_nodes, enabled, expires_at,
        max_access_count, access_count, last_access_at, note, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?)`,
      [
        id,
        input.name.trim(),
        token,
        input.targetType,
        toIntBool(input.smartTemplate ?? true),
        input.maxNodes ?? null,
        toIntBool(input.enabled ?? true),
        input.expiresAt ?? null,
        input.maxAccessCount ?? null,
        input.note?.trim() || null,
        now,
        now
      ]
    )
    return this.getShare(id)!
  }

  updateShare(
    id: string,
    patch: {
      name?: string
      targetType?: ShareTargetType
      smartTemplate?: boolean
      maxNodes?: number | null
      enabled?: boolean
      expiresAt?: string | null
      maxAccessCount?: number | null
      note?: string | null
    }
  ): SubscriptionShareEntity | null {
    const existing = this.getShare(id)
    if (!existing) return null
    this.db.run(
      `UPDATE subscription_shares
       SET name = ?,
           target_type = ?,
           smart_template = ?,
           max_nodes = ?,
           enabled = ?,
           expires_at = ?,
           max_access_count = ?,
           note = ?,
           updated_at = ?
       WHERE id = ?`,
      [
        patch.name !== undefined ? patch.name.trim() : existing.name,
        patch.targetType ?? existing.targetType,
        toIntBool(patch.smartTemplate ?? existing.smartTemplate),
        patch.maxNodes === undefined ? existing.maxNodes : patch.maxNodes,
        toIntBool(patch.enabled ?? existing.enabled),
        patch.expiresAt === undefined ? existing.expiresAt : patch.expiresAt,
        patch.maxAccessCount === undefined ? existing.maxAccessCount : patch.maxAccessCount,
        patch.note === undefined ? existing.note : (patch.note?.trim() || null),
        nowIso(),
        id
      ]
    )
    return this.getShare(id)
  }

  rotateShareToken(id: string): SubscriptionShareEntity | null {
    const existing = this.getShare(id)
    if (!existing) return null
    this.db.run(
      'UPDATE subscription_shares SET token = ?, updated_at = ? WHERE id = ?',
      [randomToken(), nowIso(), id]
    )
    return this.getShare(id)
  }

  deleteShare(id: string): boolean {
    const existing = this.getShare(id)
    if (!existing) return false
    this.db.run('DELETE FROM subscription_shares WHERE id = ?', [id])
    return true
  }

  recordShareAccess(id: string): void {
    const now = nowIso()
    this.db.run(
      'UPDATE subscription_shares SET access_count = access_count + 1, last_access_at = ?, updated_at = ? WHERE id = ?',
      [now, now, id]
    )
  }

  private computeShareStatus(row: {
    enabled: boolean
    expiresAt: string | null
    maxAccessCount: number | null
    accessCount: number
  }): ShareStatus {
    if (!row.enabled) return 'disabled'
    if (row.expiresAt && new Date(row.expiresAt).getTime() <= Date.now()) return 'expired'
    if (row.maxAccessCount != null && row.maxAccessCount > 0 && row.accessCount >= row.maxAccessCount) {
      return 'exhausted'
    }
    return 'active'
  }

  private mapShare(row: Row): SubscriptionShareEntity {
    const token = String(row.token)
    const enabled = fromIntBool(row.enabled)
    const expiresAt = row.expires_at == null ? null : String(row.expires_at)
    const maxAccessCount = row.max_access_count == null ? null : Number(row.max_access_count)
    const accessCount = Number(row.access_count ?? 0)
    const publicBaseUrl = this.getSettings().publicBaseUrl.replace(/\/+$/, '')
    const clashPath = `/share/${token}/clash.yaml`
    const v2rayPath = `/share/${token}/v2ray.txt`
    return {
      id: String(row.id),
      name: String(row.name),
      token,
      targetType: String(row.target_type) as ShareTargetType,
      smartTemplate: fromIntBool(row.smart_template),
      maxNodes: row.max_nodes == null ? null : Number(row.max_nodes),
      enabled,
      expiresAt,
      maxAccessCount,
      accessCount,
      lastAccessAt: row.last_access_at == null ? null : String(row.last_access_at),
      note: row.note == null ? null : String(row.note),
      status: this.computeShareStatus({ enabled, expiresAt, maxAccessCount, accessCount }),
      clashPath,
      v2rayPath,
      clashUrl: publicBaseUrl ? `${publicBaseUrl}${clashPath}` : clashPath,
      v2rayUrl: publicBaseUrl ? `${publicBaseUrl}${v2rayPath}` : v2rayPath,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at)
    }
  }

  // ==================== 一键备份与导入 ====================

  exportBackup(options: { includeSecrets?: boolean; includeAliveNodes?: boolean } = {}): BackupPayload {
    const includeSecrets = Boolean(options.includeSecrets)
    const includeAliveNodes = Boolean(options.includeAliveNodes)
    const rawSettings = this.getSettings()
    const exportedSettings: Partial<AppSettings> = includeSecrets
      ? structuredClone(rawSettings)
      : {
          ...structuredClone(rawSettings),
          subToken: '',
          telegram: {
            ...structuredClone(rawSettings.telegram),
            botToken: '',
            botTokenSet: false
          },
          github: {
            ...structuredClone(rawSettings.github),
            token: '',
            tokenSet: false
          }
        }

    const sources = this.db
      .all<Row>('SELECT * FROM subscription_sources ORDER BY created_at DESC')
      .map((row) => this.mapSource(row))

    const shares = this.db
      .all<Row>('SELECT * FROM subscription_shares ORDER BY created_at DESC')
      .map((row) => ({
        id: String(row.id),
        name: String(row.name),
        token: String(row.token),
        targetType: String(row.target_type) as ShareTargetType,
        smartTemplate: fromIntBool(row.smart_template),
        maxNodes: row.max_nodes == null ? null : Number(row.max_nodes),
        enabled: fromIntBool(row.enabled),
        expiresAt: row.expires_at == null ? null : String(row.expires_at),
        maxAccessCount: row.max_access_count == null ? null : Number(row.max_access_count),
        accessCount: Number(row.access_count ?? 0),
        lastAccessAt: row.last_access_at == null ? null : String(row.last_access_at),
        note: row.note == null ? null : String(row.note),
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at)
      }))

    const reusablePool = this.db
      .all<PoolRow>('SELECT * FROM node_pool ORDER BY quality_score DESC, updated_at DESC')
      .map((row) => ({
        id: String(row.id),
        fingerprint: String(row.fingerprint),
        node: this.plainNode(safeJsonParse<NodeEntity>(String(row.node_json ?? '{}'), this.emptyNodeEntity())),
        qualityScore: Number(row.quality_score ?? 0),
        successStreak: Number(row.success_streak ?? 0),
        failStreak: Number(row.fail_streak ?? 0),
        aliveFailStreak: Number(row.alive_fail_streak ?? 0),
        speedFailStreak: Number(row.speed_fail_streak ?? 0),
        latencyFailStreak: Number(row.latency_fail_streak ?? 0),
        keepForReprobe: fromIntBool(row.keep_for_reprobe),
        poolReason: row.pool_reason == null ? null : String(row.pool_reason),
        nextRecheckAt: row.next_recheck_at == null ? null : String(row.next_recheck_at),
        lastPoolAt: row.last_pool_at == null ? null : String(row.last_pool_at),
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at)
      }))

    const aliveNodes = includeAliveNodes
      ? this.db.all<Row>('SELECT * FROM nodes WHERE alive = 1 ORDER BY latency_ms ASC, created_at DESC').map((row) => this.mapNode(row))
      : undefined

    return {
      schemaVersion: 1,
      exportedAt: nowIso(),
      app: 'proxynest',
      includesSecrets: includeSecrets,
      includesAliveNodes: includeAliveNodes,
      settings: exportedSettings,
      sources,
      shares,
      reusablePool,
      ...(includeAliveNodes ? { aliveNodes } : {})
    }
  }

  importBackup(
    payload: BackupPayload,
    options: { mode: 'merge' | 'replace'; sections: BackupImportSection[] }
  ): BackupImportResult {
    const mode = options.mode === 'replace' ? 'replace' : 'merge'
    const sectionSet = new Set<BackupImportSection>(options.sections)
    const applied = {
      settings: false,
      sources: 0,
      shares: 0,
      reusablePool: 0,
      aliveNodes: 0
    }
    const now = nowIso()

    this.db.transaction(() => {
      if (sectionSet.has('settings') && payload.settings && typeof payload.settings === 'object') {
        const current = this.getSettings()
        const sanitized = sanitizePlainObject(payload.settings) as Record<string, unknown>
        const filtered: Record<string, unknown> = {}
        for (const [key, value] of Object.entries(sanitized)) {
          if (ALLOWED_SETTINGS_KEYS.has(key) || (payload.includesSecrets && key === 'subToken')) {
            filtered[key] = value
          }
        }
        const merged = this.normalizeSettings(
          deepMerge(current as unknown as Record<string, unknown>, filtered) as unknown as AppSettings
        )
        merged.auth.sessionTtlDays = this.clampInt(merged.auth.sessionTtlDays, 1, 90, current.auth.sessionTtlDays)
        if (!payload.includesSecrets) {
          merged.subToken = current.subToken
          merged.telegram.botToken = current.telegram.botToken
          merged.telegram.botTokenSet = Boolean(current.telegram.botToken)
          merged.github.token = current.github.token
          merged.github.tokenSet = Boolean(current.github.token)
        } else {
          if (!merged.subToken || !String(merged.subToken).trim()) {
            merged.subToken = current.subToken
          }
          if (!merged.telegram.botToken) {
            merged.telegram.botToken = current.telegram.botToken
          }
          merged.telegram.botTokenSet = Boolean(merged.telegram.botToken)
          if (!merged.github.token) {
            merged.github.token = current.github.token
          }
          merged.github.tokenSet = Boolean(merged.github.token)
        }
        this.db.run(
          `INSERT INTO settings (key, value_json, updated_at)
           VALUES ('app', ?, ?)
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
          [JSON.stringify(merged), now],
          false
        )
        applied.settings = true
      }

      if (sectionSet.has('sources') && Array.isArray(payload.sources)) {
        if (mode === 'replace') {
          this.db.run('DELETE FROM subscription_sources', [], false)
        }
        for (const src of payload.sources) {
          if (!src || typeof src.url !== 'string' || !src.url.trim()) continue
          const url = src.url.trim()
          const id = src.id && String(src.id).trim() ? String(src.id).trim() : newId('sub')
          this.db.run(
            `INSERT INTO subscription_sources
             (id, name, url, original_url, enabled, valid, last_fetch_at, last_error, last_success_at,
              failed_fetch_count, auto_delete_failed_fetches, discovered_by, content_signature, node_count, type_summary_json, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(url) DO UPDATE SET
               name = excluded.name,
               original_url = excluded.original_url,
               enabled = excluded.enabled,
               valid = excluded.valid,
               last_fetch_at = excluded.last_fetch_at,
               last_error = excluded.last_error,
               last_success_at = excluded.last_success_at,
               failed_fetch_count = excluded.failed_fetch_count,
               auto_delete_failed_fetches = excluded.auto_delete_failed_fetches,
               discovered_by = excluded.discovered_by,
               content_signature = excluded.content_signature,
               node_count = excluded.node_count,
               type_summary_json = excluded.type_summary_json,
               updated_at = excluded.updated_at`,
            [
              id,
              src.name ?? null,
              url,
              src.originalUrl ?? null,
              toIntBool(src.enabled ?? true),
              toIntBool(src.valid ?? false),
              src.lastFetchAt ?? null,
              src.lastError ?? null,
              src.lastSuccessAt ?? null,
              Number.isFinite(Number(src.failedFetchCount)) ? Number(src.failedFetchCount) : 0,
              src.autoDeleteFailedFetches ?? null,
              src.discoveredBy ?? null,
              src.contentSignature ?? null,
              Number.isFinite(Number(src.nodeCount)) ? Number(src.nodeCount) : 0,
              JSON.stringify(src.typeSummary ?? {}),
              src.createdAt || now,
              src.updatedAt || now
            ],
            false
          )
          applied.sources += 1
        }
      }

      if (sectionSet.has('shares') && Array.isArray(payload.shares)) {
        if (mode === 'replace') {
          this.db.run('DELETE FROM subscription_shares', [], false)
        }
        for (const share of payload.shares) {
          if (!share || !share.name || !share.token || !share.targetType) continue
          const id = share.id && String(share.id).trim() ? String(share.id).trim() : newId('shr')
          const token = String(share.token).trim()
          this.db.run(
            `INSERT INTO subscription_shares
             (id, name, token, target_type, smart_template, max_nodes, enabled, expires_at,
              max_access_count, access_count, last_access_at, note, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(token) DO UPDATE SET
               name = excluded.name,
               target_type = excluded.target_type,
               smart_template = excluded.smart_template,
               max_nodes = excluded.max_nodes,
               enabled = excluded.enabled,
               expires_at = excluded.expires_at,
               max_access_count = excluded.max_access_count,
               access_count = excluded.access_count,
               last_access_at = excluded.last_access_at,
               note = excluded.note,
               updated_at = excluded.updated_at`,
            [
              id,
              String(share.name).trim(),
              token,
              String(share.targetType),
              toIntBool(share.smartTemplate ?? true),
              share.maxNodes ?? null,
              toIntBool(share.enabled ?? true),
              share.expiresAt ?? null,
              share.maxAccessCount ?? null,
              Number.isFinite(Number(share.accessCount)) ? Number(share.accessCount) : 0,
              share.lastAccessAt ?? null,
              share.note ?? null,
              share.createdAt || now,
              share.updatedAt || now
            ],
            false
          )
          applied.shares += 1
        }
      }

      if (sectionSet.has('reusablePool') && Array.isArray(payload.reusablePool)) {
        if (mode === 'replace') {
          this.db.run('DELETE FROM node_pool', [], false)
        }
        for (const item of payload.reusablePool) {
          if (!item || !item.fingerprint || !item.node) continue
          const plain = this.plainNode(item.node)
          const id = item.id && String(item.id).trim() ? String(item.id).trim() : newId('pool')
          this.db.run(
            `INSERT INTO node_pool
             (id, fingerprint, node_json, quality_score, success_streak, fail_streak,
              alive_fail_streak, speed_fail_streak, latency_fail_streak,
              keep_for_reprobe, pool_reason, last_pool_at, next_recheck_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(fingerprint) DO UPDATE SET
               node_json = excluded.node_json,
               quality_score = excluded.quality_score,
               success_streak = excluded.success_streak,
               fail_streak = excluded.fail_streak,
               alive_fail_streak = excluded.alive_fail_streak,
               speed_fail_streak = excluded.speed_fail_streak,
               latency_fail_streak = excluded.latency_fail_streak,
               keep_for_reprobe = excluded.keep_for_reprobe,
               pool_reason = excluded.pool_reason,
               last_pool_at = excluded.last_pool_at,
               next_recheck_at = excluded.next_recheck_at,
               updated_at = excluded.updated_at`,
            [
              id,
              String(item.fingerprint),
              JSON.stringify(plain),
              Number(item.qualityScore ?? 0),
              Number(item.successStreak ?? 0),
              Number(item.failStreak ?? 0),
              Number(item.aliveFailStreak ?? 0),
              Number(item.speedFailStreak ?? 0),
              Number(item.latencyFailStreak ?? 0),
              toIntBool(item.keepForReprobe ?? true),
              item.poolReason ?? null,
              item.lastPoolAt ?? now,
              item.nextRecheckAt ?? null,
              item.createdAt || now,
              item.updatedAt || now
            ],
            false
          )
          applied.reusablePool += 1
        }
      }

      if (sectionSet.has('aliveNodes') && Array.isArray(payload.aliveNodes)) {
        if (mode === 'replace') {
          this.db.run('DELETE FROM nodes', [], false)
        }
        const existingByFp = new Map<string, string>()
        if (mode === 'merge') {
          for (const row of this.db.all<Row>('SELECT id, fingerprint FROM nodes')) {
            existingByFp.set(String(row.fingerprint), String(row.id))
          }
        }
        for (const node of payload.aliveNodes) {
          if (!node || !node.fingerprint || !node.server || !node.port) continue
          const existingId = existingByFp.get(node.fingerprint)
          const id = existingId ?? (node.id && String(node.id).trim() ? String(node.id).trim() : newId('node'))
          if (existingId) {
            this.db.run(
              `UPDATE nodes
               SET source_ids_json = ?, protocol = ?, original_name = ?, display_name = ?,
                   raw_uri = ?, clash_json = ?, server = ?, port = ?, country_code = ?,
                   country_name = ?, exit_ip = ?, alive = ?, latency_ms = ?, speed_bps = ?,
                   speed_qualified = ?, security_json = ?, unlock_json = ?, duplicate_group = ?,
                   last_tested_at = ?, updated_at = ?
               WHERE id = ?`,
              [
                JSON.stringify(node.sourceIds ?? []),
                String(node.protocol ?? 'unknown'),
                String(node.originalName ?? ''),
                String(node.displayName ?? ''),
                node.rawUri ?? null,
                node.clash ? JSON.stringify(node.clash) : null,
                String(node.server),
                Number(node.port),
                node.countryCode ?? null,
                node.countryName ?? null,
                node.exitIp ?? null,
                toIntBool(Boolean(node.alive)),
                node.latencyMs ?? null,
                node.speedBps ?? null,
                toIntBool(Boolean(node.speedQualified)),
                JSON.stringify(node.security ?? { risk: 'unknown', checkedAt: '' }),
                JSON.stringify(node.unlock ?? {}),
                node.duplicateGroup ?? null,
                node.lastTestedAt ?? null,
                node.updatedAt || now,
                id
              ],
              false
            )
          } else {
            this.db.run(
              `INSERT INTO nodes
               (id, fingerprint, source_ids_json, protocol, original_name, display_name, raw_uri, clash_json,
                server, port, country_code, country_name, exit_ip, alive, latency_ms, speed_bps,
                speed_qualified, security_json, unlock_json, duplicate_group, last_tested_at, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                id,
                String(node.fingerprint),
                JSON.stringify(node.sourceIds ?? []),
                String(node.protocol ?? 'unknown'),
                String(node.originalName ?? ''),
                String(node.displayName ?? ''),
                node.rawUri ?? null,
                node.clash ? JSON.stringify(node.clash) : null,
                String(node.server),
                Number(node.port),
                node.countryCode ?? null,
                node.countryName ?? null,
                node.exitIp ?? null,
                toIntBool(Boolean(node.alive)),
                node.latencyMs ?? null,
                node.speedBps ?? null,
                toIntBool(Boolean(node.speedQualified)),
                JSON.stringify(node.security ?? { risk: 'unknown', checkedAt: '' }),
                JSON.stringify(node.unlock ?? {}),
                node.duplicateGroup ?? null,
                node.lastTestedAt ?? null,
                node.createdAt || now,
                node.updatedAt || now
              ],
              false
            )
            existingByFp.set(node.fingerprint, id)
          }
          applied.aliveNodes += 1
        }
      }
    })

    // 事务结束后立即落盘，避免进程异常退出丢失导入数据
    this.db.persist()

    return {
      mode,
      applied
    }
  }

  dashboardSummary(): Record<string, unknown> {
    const lastRun = this.db.get<Row>('SELECT * FROM test_runs ORDER BY created_at DESC LIMIT 1')
    return {
      subscriptions: Number(this.db.get<Row>('SELECT COUNT(*) AS c FROM subscription_sources')?.c ?? 0),
      totalNodes: Number(this.db.get<Row>('SELECT COUNT(*) AS c FROM nodes')?.c ?? 0),
      uniqueNodes: Number(this.db.get<Row>('SELECT COUNT(DISTINCT fingerprint) AS c FROM nodes')?.c ?? 0),
      aliveNodes: Number(this.db.get<Row>('SELECT COUNT(*) AS c FROM nodes WHERE alive = 1')?.c ?? 0),
      speedNodes: Number(this.db.get<Row>('SELECT COUNT(*) AS c FROM nodes WHERE speed_qualified = 1')?.c ?? 0),
      reusableNodes: this.getReusableCount(),
      countries: Number(
        this.db.get<Row>(
          "SELECT COUNT(DISTINCT country_code) AS c FROM nodes WHERE alive = 1 AND country_code IS NOT NULL AND country_code <> ''"
        )?.c ?? 0
      ),
      lastRun: lastRun
        ? {
            id: String(lastRun.id),
            type: String(lastRun.type),
            status: String(lastRun.status),
            finishedAt: lastRun.finished_at ? String(lastRun.finished_at) : null
          }
        : null
    }
  }

  private mapSource(row: Row): SourceEntity {
    return {
      id: String(row.id),
      name: row.name == null ? null : String(row.name),
      url: String(row.url),
      originalUrl: row.original_url == null ? null : String(row.original_url),
      enabled: fromIntBool(row.enabled),
      valid: fromIntBool(row.valid),
      lastFetchAt: row.last_fetch_at == null ? null : String(row.last_fetch_at),
      lastError: row.last_error == null ? null : String(row.last_error),
      lastSuccessAt: row.last_success_at == null ? null : String(row.last_success_at),
      failedFetchCount: Number(row.failed_fetch_count ?? 0),
      autoDeleteFailedFetches:
        row.auto_delete_failed_fetches == null ? null : Number(row.auto_delete_failed_fetches),
      discoveredBy: row.discovered_by == null ? null : String(row.discovered_by),
      contentSignature: row.content_signature == null ? null : String(row.content_signature),
      nodeCount: Number(row.node_count ?? 0),
      typeSummary: safeJsonParse<Record<string, number>>(String(row.type_summary_json ?? '{}'), {}),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at)
    }
  }

  private mapNode(row: Row): NodeEntity {
    const speedBps = row.speed_bps == null ? null : Number(row.speed_bps)
    const security = safeJsonParse<SecurityCheck>(String(row.security_json ?? '{}'), {
      risk: 'unknown',
      checkedAt: ''
    })
    const node: NodeEntity = {
      id: String(row.id),
      fingerprint: String(row.fingerprint),
      sourceIds: safeJsonParse<string[]>(String(row.source_ids_json ?? '[]'), []),
      protocol: String(row.protocol) as NodeEntity['protocol'],
      originalName: String(row.original_name),
      displayName: String(row.display_name),
      rawUri: row.raw_uri == null ? null : String(row.raw_uri),
      clash: row.clash_json == null ? null : safeJsonParse<Record<string, unknown>>(String(row.clash_json), {}),
      server: String(row.server),
      port: Number(row.port),
      countryCode: row.country_code == null ? null : String(row.country_code),
      countryName: row.country_name == null ? null : String(row.country_name),
      exitIp: row.exit_ip == null ? null : String(row.exit_ip),
      alive: fromIntBool(row.alive),
      latencyMs: row.latency_ms == null ? null : Number(row.latency_ms),
      speedBps,
      speedMBps: toMBps(speedBps),
      speedQualified: fromIntBool(row.speed_qualified),
      security: {
        risk: security.risk ?? 'unknown',
        detail: security.detail,
        checkedAt: security.checkedAt || ''
      },
      unlock: safeJsonParse<UnlockMap>(String(row.unlock_json ?? '{}'), {}),
      duplicateGroup: row.duplicate_group == null ? null : String(row.duplicate_group),
      lastTestedAt: row.last_tested_at == null ? null : String(row.last_tested_at),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at)
    }
    return {
      ...node,
      shareUri: toShareUri(node)
    }
  }

  private emptyNodeEntity(): NodeEntity {
    const now = nowIso()
    return {
      id: '',
      fingerprint: '',
      sourceIds: [],
      protocol: 'unknown',
      originalName: '',
      displayName: '',
      rawUri: null,
      clash: null,
      server: '',
      port: 0,
      countryCode: null,
      countryName: null,
      exitIp: null,
      alive: false,
      latencyMs: null,
      speedBps: null,
      speedMBps: null,
      speedQualified: false,
      security: {
        risk: 'unknown',
        checkedAt: ''
      },
      unlock: {},
      duplicateGroup: null,
      lastTestedAt: null,
      createdAt: now,
      updatedAt: now
    }
  }

  private mapReusableNode(row: PoolRow): ReusableNodeEntity {
    const node = safeJsonParse<NodeEntity>(String(row.node_json ?? '{}'), this.emptyNodeEntity())
    const security = node.security ?? { risk: 'unknown' as const, checkedAt: '' }
    return {
      ...node,
      security: {
        risk: security.risk ?? 'unknown',
        detail: security.detail,
        checkedAt: security.checkedAt || ''
      },
      shareUri: toShareUri(node),
      poolId: String(row.id),
      qualityScore: Number(row.quality_score ?? 0),
      successStreak: Number(row.success_streak ?? 0),
      failStreak: Number(row.fail_streak ?? 0),
      aliveFailStreak: Number(row.alive_fail_streak ?? row.fail_streak ?? 0),
      speedFailStreak: Number(row.speed_fail_streak ?? 0),
      latencyFailStreak: Number(row.latency_fail_streak ?? 0),
      keepForReprobe: fromIntBool(row.keep_for_reprobe),
      poolReason: row.pool_reason == null ? null : String(row.pool_reason),
      nextRecheckAt: row.next_recheck_at == null ? null : String(row.next_recheck_at),
      lastPoolAt: row.last_pool_at == null ? null : String(row.last_pool_at),
      poolUpdatedAt: String(row.updated_at)
    }
  }

  private mergeNode(node: NodeEntity, patch: Partial<NodeEntity>): NodeEntity {
    const speedBps = patch.speedBps === undefined ? node.speedBps : patch.speedBps
    return {
      ...node,
      ...patch,
      unlock: patch.unlock ?? node.unlock,
      speedBps,
      speedMBps: speedBps === undefined ? patch.speedMBps ?? node.speedMBps : toMBps(speedBps),
      updatedAt: nowIso()
    }
  }

  private affectsReusableQuality(patch: Partial<NodeEntity>): boolean {
    return (
      'displayName' in patch ||
      'alive' in patch ||
      'latencyMs' in patch ||
      'speedBps' in patch ||
      'speedQualified' in patch ||
      'security' in patch ||
      'countryCode' in patch ||
      'countryName' in patch ||
      'exitIp' in patch ||
      'unlock' in patch
    )
  }

  private plainNode(node: NodeEntity): NodeEntity {
    const {
      poolId: _poolId,
      qualityScore: _qualityScore,
      successStreak: _successStreak,
      failStreak: _failStreak,
      aliveFailStreak: _aliveFailStreak,
      speedFailStreak: _speedFailStreak,
      latencyFailStreak: _latencyFailStreak,
      keepForReprobe: _keepForReprobe,
      poolReason: _poolReason,
      nextRecheckAt: _nextRecheckAt,
      lastPoolAt: _lastPoolAt,
      poolUpdatedAt: _poolUpdatedAt,
      ...plain
    } = node as NodeEntity & Partial<ReusableNodeEntity>
    return plain
  }

  private extractReusableNode(entry: ReusableNodeEntity): NodeEntity {
    return this.plainNode(entry)
  }

  private mapRun(row: Row): TestRunEntity {
    return {
      id: String(row.id),
      type: String(row.type) as TestRunEntity['type'],
      status: String(row.status) as TestRunEntity['status'],
      params: safeJsonParse<Record<string, unknown>>(String(row.params_json ?? '{}'), {}),
      progress: safeJsonParse<RunProgress | null>(
        row.progress_json == null ? null : String(row.progress_json),
        null
      ),
      stats: safeJsonParse<Record<string, unknown>>(String(row.stats_json ?? '{}'), {}),
      error: row.error == null ? null : String(row.error),
      startedAt: row.started_at == null ? null : String(row.started_at),
      finishedAt: row.finished_at == null ? null : String(row.finished_at),
      createdAt: String(row.created_at)
    }
  }

  private mapArtifact(row: Row): ArtifactEntity {
    const publicBaseUrl = this.getSettings().publicBaseUrl.replace(/\/+$/, '')
    return {
      id: String(row.id),
      key: String(row.key),
      title: String(row.title),
      format: String(row.format) as ArtifactEntity['format'],
      filePath: String(row.file_path),
      publicPath: String(row.public_path),
      url: publicBaseUrl ? `${publicBaseUrl}${String(row.public_path)}` : String(row.public_path),
      nodeCount: Number(row.node_count ?? 0),
      token: String(row.token),
      updatedAt: String(row.updated_at)
    }
  }

  private dedupeKey(node: NodeEntity, mode: DedupeMode): string {
    if (mode === 'strict_uri') {
      return sha256(node.rawUri || JSON.stringify(node.clash || {}))
    }
    if (mode === 'endpoint') {
      return `${node.protocol}:${node.server}:${node.port}`.toLowerCase()
    }
    if (mode === 'exit_ip_after_alive') {
      return `${node.protocol}:${node.exitIp || node.server}:${node.countryCode || ''}`.toLowerCase()
    }
    return node.fingerprint
  }

  private dedupeNormalizedNodes(nodes: NormalizedNode[], mode: DedupeMode): NormalizedNode[] {
    const seen = new Map<string, NormalizedNode>()
    for (const node of nodes) {
      const key = this.normalizedNodeDedupeKey(node, mode)
      if (!seen.has(key)) {
        seen.set(key, node)
      }
    }
    return [...seen.values()]
  }

  private normalizedNodeDedupeKey(node: NormalizedNode, mode: DedupeMode): string {
    if (mode === 'strict_uri') {
      return sha256(node.rawUri || JSON.stringify(node.clash || {}))
    }
    if (mode === 'endpoint') {
      return `${node.protocol}:${node.server}:${node.port}`.toLowerCase()
    }
    if (mode === 'exit_ip_after_alive') {
      return `${node.protocol}:${node.server}:${node.port}`.toLowerCase()
    }
    return node.fingerprint
  }

  private pickBetterNode(a: NodeEntity, b: NodeEntity): NodeEntity {
    const score = (node: NodeEntity): number => {
      const securityPenalty = securityRiskOf(node) === 'suspicious' ? 100000 : 0
      return (
        (node.alive ? 10000 : 0) +
        (node.speedBps ?? 0) / 1024 / 1024 +
        Object.values(node.unlock).filter((item) => item?.available).length * 100 -
        (node.latencyMs ?? 9999) / 10 +
        node.sourceIds.length -
        securityPenalty
      )
    }
    return score(b) > score(a) ? b : a
  }
}
