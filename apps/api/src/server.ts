import fs from 'node:fs'
import path from 'node:path'
import dotenv from 'dotenv'
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import cookie from '@fastify/cookie'
import cors from '@fastify/cors'
import fastifyStatic from '@fastify/static'
import cron, { type ScheduledTask } from 'node-cron'
import { z } from 'zod'
import { loadConfig } from './config'
import { AppDb } from './db'
import { Store } from './store'
import { SubscriptionService } from './subscriptions'
import { exportClashSubscription, exportV2raySubscription } from './codec'
import { ArtifactService } from './artifacts'
import { TelegramService } from './telegram'
import { GeoIpService } from './geoip'
import { createProbeEngine } from './tester'
import { TaskQueue } from './tasks'
import {
  LoginRateLimiter,
  PublicTokenRateLimiter,
  isOriginAllowed,
  isSecureRequest
} from './security'
import { HttpError, sendOk } from './utils'
import type {
  ArtifactEntity,
  AuthUser,
  BackupImportSection,
  BackupPayload,
  DedupeMode,
  FullRunParams,
  ScheduledRunType,
  ShareTargetType,
  SubscriptionShareEntity,
  UnlockPlatform
} from './types'

const cookieName = 'proxynest_session'
const appRoot = path.resolve(__dirname, '../../..')
dotenv.config({ path: path.join(appRoot, '.env') })
dotenv.config()

const bodyOrEmpty = (request: FastifyRequest): Record<string, unknown> => {
  return request.body && typeof request.body === 'object' ? (request.body as Record<string, unknown>) : {}
}

const cleanupStaleMihomoWorkDirs = (mihomoDir: string): number => {
  if (!fs.existsSync(mihomoDir)) return 0
  let removed = 0
  for (const entry of fs.readdirSync(mihomoDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^probe(?:_batch)?_/.test(entry.name)) continue
    fs.rmSync(path.join(mihomoDir, entry.name), { recursive: true, force: true })
    removed += 1
  }
  return removed
}

const requestOrigin = (request: FastifyRequest): string => {
  const forwardedProto = String(request.headers['x-forwarded-proto'] ?? '').split(',')[0]?.trim()
  const forwardedHost = String(request.headers['x-forwarded-host'] ?? '').split(',')[0]?.trim()
  const host = forwardedHost || request.headers.host
  if (!host) return ''
  return `${forwardedProto || 'http'}://${host}`
}

const shouldUseRequestOrigin = (publicBaseUrl: string): boolean => {
  const base = publicBaseUrl.trim().replace(/\/+$/, '')
  return !base || /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(base)
}

const withRequestArtifactUrls = (
  items: ArtifactEntity[],
  request: FastifyRequest,
  publicBaseUrl: string
): ArtifactEntity[] => {
  if (!shouldUseRequestOrigin(publicBaseUrl)) return items
  const origin = requestOrigin(request)
  if (!origin) return items
  return items.map((artifact) => ({
    ...artifact,
    url: `${origin}${artifact.publicPath}`
  }))
}

const withRequestShareUrls = <T extends SubscriptionShareEntity>(
  items: T[],
  request: FastifyRequest,
  publicBaseUrl: string
): T[] => {
  if (!shouldUseRequestOrigin(publicBaseUrl)) return items
  const origin = requestOrigin(request)
  if (!origin) return items
  return items.map((share) => ({
    ...share,
    clashUrl: `${origin}${share.clashPath}`,
    v2rayUrl: `${origin}${share.v2rayPath}`
  }))
}

const getCookieToken = (request: FastifyRequest): string | null => {
  const cookies = request.cookies as Record<string, string | undefined>
  return cookies[cookieName] || null
}

const getBearerToken = (request: FastifyRequest): string | null => {
  const auth = request.headers.authorization
  if (auth?.startsWith('Bearer ')) return auth.slice('Bearer '.length).trim() || null
  return null
}

const getToken = (request: FastifyRequest): string | null => {
  return getCookieToken(request) || getBearerToken(request)
}

const pathnameOf = (rawUrl: string): string => {
  const raw = (rawUrl || '/').split('?')[0] || '/'
  return raw.startsWith('/') ? raw : `/${raw}`
}

const originFromReferer = (referer: string | undefined): string | undefined => {
  if (!referer) return undefined
  try {
    return new URL(referer).origin
  } catch {
    return undefined
  }
}

const formatTimestampForFilename = (date = new Date()): string => {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

const detectShareFormat = (fileParam: string | undefined, queryFormat: string | undefined, userAgent: string | undefined): 'clash' | 'v2ray' => {
  const q = (queryFormat || '').trim().toLowerCase()
  if (q === 'clash' || q === 'yaml' || q === 'yml') return 'clash'
  if (q === 'v2ray' || q === 'txt' || q === 'base64') return 'v2ray'
  const f = (fileParam || '').trim().toLowerCase()
  if (f.endsWith('.yaml') || f.endsWith('.yml') || f === 'clash') return 'clash'
  if (f.endsWith('.txt') || f === 'v2ray' || f === 'sub') return 'v2ray'
  const ua = (userAgent || '').toLowerCase()
  if (/(clash|mihomo|stash|flclash|verge|surfboard)/.test(ua)) return 'clash'
  return 'v2ray'
}

const shareTargetSchema = z.enum([
  'reusable',
  'alive',
  'speed',
  'country_backup',
  'platform_openai',
  'platform_youtube',
  'platform_netflix',
  'platform_disney'
])

const authUsers = new WeakMap<FastifyRequest, AuthUser>()

const buildDefaultFullParams = (store: Store, body: Record<string, unknown>): FullRunParams => {
  const settings = store.getSettings()
  const aliveBody = (body.alive as Record<string, unknown> | undefined) ?? {}
  const speedBody = (body.speed as Record<string, unknown> | undefined) ?? {}
  const unlockBody = (body.unlock as Record<string, unknown> | undefined) ?? {}
  const countryBackupBody = (body.countryBackup as Record<string, unknown> | undefined) ?? {}
  const timeouts = settings.probeTimeouts
  return {
    scope: 'all',
    dedupeMode: settings.dedupe.defaultMode,
    alive: {
      enabled: true,
      concurrency: settings.concurrency.aliveRecommended,
      timeoutMs: timeouts.aliveMs,
      ...aliveBody
    },
    speed: {
      enabled: true,
      concurrency: settings.concurrency.speedRecommended,
      minMBps: settings.reusablePool.minSpeedMBps,
      targetCount: 30,
      testUrl: 'https://speed.cloudflare.com/__down?bytes=10485760',
      timeoutMs: timeouts.speedMs,
      ...speedBody
    },
    unlock: {
      enabled: true,
      platforms: ['openai', 'youtube', 'netflix', 'disney'],
      concurrency: settings.concurrency.unlockRecommended,
      timeoutMs: timeouts.unlockMs,
      ...unlockBody
    },
    countryBackup: {
      enabled: true,
      perCountry: 2,
      ...countryBackupBody
    },
    notifyTelegram: body.notifyTelegram === undefined ? notifyTelegramFor(store, 'full') : Boolean(body.notifyTelegram)
  } as FullRunParams
}

const notifyTelegramFor = (store: Store, type: ScheduledRunType): boolean => {
  const settings = store.getSettings()
  const item = settings.schedule.tasks.find((task) => task.type === type)
  return Boolean(item?.notifyTelegram)
}

const main = async (): Promise<void> => {
  const config = loadConfig()
  cleanupStaleMihomoWorkDirs(config.mihomoDir)
  const db = await AppDb.open(config.dbPath)
  const store = new Store(db, config)
  await store.bootstrap()

  const subscriptions = new SubscriptionService(store, config)
  const artifacts = new ArtifactService(store, config)
  const telegram = new TelegramService(store)
  const geoip = new GeoIpService(config)
  const probe = createProbeEngine(config, () => store.getSettings())
  const tasks = new TaskQueue({ store, subscriptions, artifacts, telegram, geoip, probe })

  const app = Fastify({
    logger: true,
    bodyLimit: config.httpBodyLimitBytes
  })
  let scheduledTasks: ScheduledTask[] = []
  const runGeoIpUpdate = async (): Promise<{ updatedAt: string; bytes?: number; error?: string }> => {
    const settings = store.getSettings()
    try {
      const result = await geoip.updateDatabase(settings.geoip.databaseUrl)
      const latest = store.getSettings()
      store.saveSettings({
        ...latest,
        geoip: {
          ...latest.geoip,
          lastUpdatedAt: result.updatedAt,
          lastUpdateError: null
        }
      })
      app.log.info({ bytes: result.bytes, filePath: result.filePath }, 'GeoIP database updated')
      return { updatedAt: result.updatedAt, bytes: result.bytes }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const latest = store.getSettings()
      store.saveSettings({
        ...latest,
        geoip: {
          ...latest.geoip,
          lastUpdateError: message
        }
      })
      app.log.warn({ error: message }, 'GeoIP database update failed')
      return { updatedAt: new Date().toISOString(), error: message }
    }
  }
  const applySchedule = (): void => {
    for (const task of scheduledTasks) task.stop()
    scheduledTasks = []
    const settings = store.getSettings()
    const configuredItems = settings.schedule.tasks ?? []
    const scheduleItems = configuredItems.some((entry) => entry.enabled)
      ? configuredItems
      : settings.schedule.enabled
        ? [{ id: 'full', type: 'full' as const, enabled: true, cron: settings.schedule.cron, notifyTelegram: true }]
        : configuredItems
    for (const item of scheduleItems.filter((entry) => entry.enabled)) {
      if (!cron.validate(item.cron)) {
        app.log.warn({ id: item.id, type: item.type, cron: item.cron }, 'schedule disabled because cron expression is invalid')
        continue
      }
      scheduledTasks.push(cron.schedule(item.cron, () => {
        const params = buildScheduledRunParams(item.type, item.notifyTelegram)
        const runId = tasks.enqueue(params.type, params.params)
        app.log.info({ runId, scheduleId: item.id, type: item.type, cron: item.cron }, 'scheduled run enqueued')
      }))
    }
    if (settings.geoip.autoUpdate && cron.validate(settings.geoip.updateCron)) {
      scheduledTasks.push(cron.schedule(settings.geoip.updateCron, () => {
        void runGeoIpUpdate()
      }))
    }
  }

  const buildScheduledRunParams = (
    type: ScheduledRunType,
    notifyTelegram = false
  ): { type: 'full' | 'alive' | 'speed' | 'unlock'; params: Record<string, unknown> } => {
    const settings = store.getSettings()
    if (type === 'full') {
      return {
        type: 'full',
        params: buildDefaultFullParams(store, { notifyTelegram }) as unknown as Record<string, unknown>
      }
    }
    if (type === 'pool_alive') {
      return {
        type: 'alive',
        params: {
          scope: 'pool',
          includeAllPool: true,
          concurrency: Math.min(20, settings.concurrency.aliveRecommended),
          timeoutMs: settings.probeTimeouts.aliveMs,
          notifyTelegram
        }
      }
    }
    if (type === 'unlock') {
      return {
        type: 'unlock',
        params: {
          scope: 'alive',
          platforms: ['openai', 'youtube', 'netflix', 'disney'] as UnlockPlatform[],
          concurrency: settings.concurrency.unlockRecommended,
          timeoutMs: settings.probeTimeouts.unlockMs,
          notifyTelegram
        }
      }
    }
    return {
      type: 'speed',
      params: {
        scope: 'alive',
        concurrency: settings.concurrency.speedRecommended,
        minMBps: settings.reusablePool.minSpeedMBps,
        targetCount: 30,
        testUrl: 'https://speed.cloudflare.com/__down?bytes=10485760',
        timeoutMs: settings.probeTimeouts.speedMs,
        notifyTelegram
      }
    }
  }

  const loginLimiter = new LoginRateLimiter()
  const publicTokenLimiter = new PublicTokenRateLimiter()

  await app.register(cors, {
    delegator: (req, cb) => {
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined
      const allowed = isOriginAllowed(
        origin,
        req.headers.host,
        store.getSettings().publicBaseUrl,
        config.corsAllowedOrigins
      )
      cb(null, {
        origin: allowed ? (origin || false) : false,
        credentials: allowed
      })
    }
  })
  await app.register(cookie, {
    secret: config.cookieSecret
  })
  const webIndexPath = path.join(config.webDistDir, 'index.html')
  if (fs.existsSync(webIndexPath)) {
    await app.register(fastifyStatic, {
      root: config.webDistDir,
      prefix: '/',
      decorateReply: false
    })
    app.log.info({ webDistDir: config.webDistDir }, 'web panel static files enabled')
  } else {
    app.log.warn(
      { webDistDir: config.webDistDir, webIndexPath },
      'web panel static files not found; run npm run build:all or set WEB_DIST_DIR'
    )
  }

  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff')
    reply.header('X-Frame-Options', 'DENY')
    reply.header('Referrer-Policy', 'no-referrer')
    const pathname = pathnameOf(request.url)
    if (pathname.startsWith('/api/')) {
      reply.header('Cache-Control', 'no-store')
    }
    return payload
  })

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof z.ZodError) {
      return reply.status(400).send({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: error.issues[0]?.message || '请求参数校验失败'
        }
      })
    }
    const http = error instanceof HttpError ? error : null
    const statusCode = http?.statusCode ?? (error.statusCode && error.statusCode >= 400 && error.statusCode < 600 ? error.statusCode : 500)
    reply.status(statusCode).send({
      ok: false,
      error: {
        code: http?.code ?? (statusCode === 413 ? 'PAYLOAD_TOO_LARGE' : 'INTERNAL_ERROR'),
        message: http?.message ?? error.message ?? 'Internal error'
      }
    })
  })

  app.addHook('preHandler', async (request, _reply) => {
    const pathname = pathnameOf(request.url)
    if (pathname.startsWith('/sub/') || pathname.startsWith('/share/')) return
    if (!pathname.startsWith('/api/')) return

    const isStateChanging = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method.toUpperCase())
    const originHeader = typeof request.headers.origin === 'string' ? request.headers.origin : undefined
    const refererOrigin = originFromReferer(typeof request.headers.referer === 'string' ? request.headers.referer : undefined)
    const originToCheck = originHeader || refererOrigin
    const settings = store.getSettings()

    if (pathname === '/api/auth/login' || pathname === '/api/auth/logout') {
      if (isStateChanging && originToCheck && !isOriginAllowed(originToCheck, request.headers.host, settings.publicBaseUrl, config.corsAllowedOrigins)) {
        throw new HttpError(403, 'CSRF_BLOCKED', '跨站请求已被拦截')
      }
      return
    }

    const cookieToken = getCookieToken(request)
    const bearerToken = getBearerToken(request)
    const token = cookieToken || bearerToken
    const user = token ? store.getSessionUser(token) : null
    if (!user) {
      throw new HttpError(401, 'UNAUTHORIZED', '请先登录')
    }
    if (isStateChanging && !bearerToken && cookieToken && originToCheck) {
      if (!isOriginAllowed(originToCheck, request.headers.host, settings.publicBaseUrl, config.corsAllowedOrigins)) {
        throw new HttpError(403, 'CSRF_BLOCKED', '跨站请求已被拦截')
      }
    }
    authUsers.set(request, user)
  })

  app.post('/api/auth/login', async (request, reply) => {
    const schema = z.object({
      username: z.string().trim().min(1, '请输入用户名').max(64),
      password: z.string().min(1, '请输入密码').max(256)
    })
    const body = schema.parse(request.body)
    const clientIp = request.ip || 'unknown'
    const check = loginLimiter.check(clientIp, body.username)
    if (!check.allowed) {
      reply.header('Retry-After', String(check.retryAfterSec))
      throw new HttpError(429, 'TOO_MANY_ATTEMPTS', `登录失败次数过多，请在 ${check.retryAfterSec} 秒后重试`)
    }
    const user = await store.verifyCredentials(body.username, body.password)
    if (!user) {
      const nextState = loginLimiter.recordFailure(clientIp, body.username)
      if (!nextState.allowed) {
        reply.header('Retry-After', String(nextState.retryAfterSec))
        throw new HttpError(429, 'TOO_MANY_ATTEMPTS', `登录失败次数过多，账号已临时锁定 ${nextState.retryAfterSec} 秒`)
      }
      throw new HttpError(401, 'BAD_CREDENTIALS', '用户名或密码错误')
    }
    loginLimiter.recordSuccess(clientIp, body.username)
    const token = store.createSession(user.id, {
      ip: clientIp,
      userAgent: typeof request.headers['user-agent'] === 'string' ? request.headers['user-agent'] : undefined
    })
    const settings = store.getSettings()
    reply.setCookie(cookieName, token, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: isSecureRequest(request),
      maxAge: settings.auth.sessionTtlDays * 24 * 60 * 60
    })
    const defaultPasswordWarning = await store.isUsingDefaultPassword(user.id)
    return sendOk(reply, { user: { ...user, defaultPasswordWarning } })
  })

  app.post('/api/auth/logout', async (request, reply) => {
    const token = getToken(request)
    if (token) store.deleteSession(token)
    reply.clearCookie(cookieName, { path: '/' })
    return sendOk(reply, true)
  })

  app.post('/api/auth/logout-all', async (request, reply) => {
    const user = authUsers.get(request)
    if (!user) throw new HttpError(401, 'UNAUTHORIZED', '请先登录')
    store.deleteAllSessionsForUser(user.id)
    reply.clearCookie(cookieName, { path: '/' })
    return sendOk(reply, true)
  })

  app.get('/api/auth/me', async (request, reply) => {
    const user = authUsers.get(request)
    if (!user) throw new HttpError(401, 'UNAUTHORIZED', '请先登录')
    const defaultPasswordWarning = await store.isUsingDefaultPassword(user.id)
    return sendOk(reply, { user: { ...user, defaultPasswordWarning } })
  })

  app.post('/api/auth/account', async (request, reply) => {
    const user = authUsers.get(request)
    if (!user) throw new HttpError(401, 'UNAUTHORIZED', '请先登录')
    const schema = z.object({
      oldPassword: z.string().min(1, '请输入当前密码').max(256),
      newUsername: z.string().trim().max(64).optional(),
      newPassword: z.string().max(256).optional()
    })
    const body = schema.parse(request.body)
    const updated = await store.updateAccount(user.id, {
      oldPassword: body.oldPassword,
      newUsername: body.newUsername === '' ? undefined : body.newUsername,
      newPassword: body.newPassword === '' ? undefined : body.newPassword
    })
    reply.clearCookie(cookieName, { path: '/' })
    return sendOk(reply, { user: updated })
  })

  app.post('/api/auth/change-password', async (request, reply) => {
    const user = authUsers.get(request)
    if (!user) throw new HttpError(401, 'UNAUTHORIZED', '请先登录')
    const schema = z.object({
      oldPassword: z.string().min(1, '请输入当前密码').max(256),
      newPassword: z.string().min(8, '新密码长度至少为 8 位').max(256)
    })
    const body = schema.parse(request.body)
    await store.updateAccount(user.id, {
      oldPassword: body.oldPassword,
      newPassword: body.newPassword
    })
    reply.clearCookie(cookieName, { path: '/' })
    return sendOk(reply, true)
  })

  app.get('/api/dashboard/summary', async (_request, reply) => {
    return sendOk(reply, store.dashboardSummary())
  })

  app.get('/api/subscriptions', async (_request, reply) => {
    return sendOk(reply, { items: store.listSources() })
  })

  app.post('/api/subscriptions/batch', async (request, reply) => {
    const schema = z.object({
      items: z.array(
        z.object({
          name: z.string().max(200).optional(),
          url: z.string().url().max(4096),
          autoDeleteFailedFetches: z.number().int().min(0).nullable().optional()
        })
      ).min(1).max(config.subscriptionMaxBatchItems),
      dedupeMode: z.enum(['strict_uri', 'normalized_config', 'endpoint', 'exit_ip_after_alive']).default('endpoint')
    })
    const body = schema.parse(request.body)
    const result = await subscriptions.addBatch(body.items, body.dedupeMode as DedupeMode)
    return sendOk(reply, result)
  })

  app.patch('/api/subscriptions/:id', async (request, reply) => {
    const params = z.object({ id: z.string() }).parse(request.params)
    const body = z.object({
      name: z.string().optional(),
      url: z.string().url().max(4096).optional(),
      enabled: z.boolean().optional(),
      autoDeleteFailedFetches: z.number().int().min(0).nullable().optional()
    }).parse(request.body)
    const source = store.updateSource(params.id, body)
    if (!source) throw new HttpError(404, 'NOT_FOUND', '订阅不存在')
    return sendOk(reply, source)
  })

  app.post('/api/subscriptions/batch-delete', async (request, reply) => {
    const body = z.object({
      ids: z.array(z.string().min(1)).min(1).max(500)
    }).parse(request.body)
    const deleted = store.deleteSourcesBatch(body.ids)
    return sendOk(reply, { deleted })
  })

  app.delete('/api/subscriptions/:id', async (request, reply) => {
    const params = z.object({ id: z.string() }).parse(request.params)
    const ok = store.deleteSource(params.id)
    if (!ok) throw new HttpError(404, 'NOT_FOUND', '订阅不存在')
    return sendOk(reply, true)
  })

  app.post('/api/subscriptions/:id/refresh', async (request, reply) => {
    const params = z.object({ id: z.string() }).parse(request.params)
    await subscriptions.refreshSource(params.id)
    return sendOk(reply, store.getSource(params.id))
  })

  app.post('/api/subscriptions/refresh-all', async (_request, reply) => {
    const result = await subscriptions.refreshAll()
    return sendOk(reply, result)
  })

  app.post('/api/subscriptions/discover-github', async (request, reply) => {
    const body = z.object({
      searchDays: z.number().int().min(1).max(365).optional(),
      maxRepos: z.number().int().min(1).max(500).optional(),
      maxCandidates: z.number().int().min(1).max(1000).optional(),
      maxAdditions: z.number().int().min(1).max(500).optional(),
      concurrency: z.number().int().min(1).max(50).optional(),
      validateCandidates: z.boolean().optional(),
      queries: z.array(z.string().min(1)).max(50).optional(),
      dedupeMode: z.enum(['strict_uri', 'normalized_config', 'endpoint', 'exit_ip_after_alive']).optional()
    }).parse(request.body ?? {})
    const result = await subscriptions.discoverGithubSources(body)
    return sendOk(reply, result)
  })

  app.post('/api/subscriptions/discover-directory', async (_request, reply) => {
    const result = await subscriptions.discoverDirectorySources()
    return sendOk(reply, result)
  })

  app.get('/api/nodes', async (request, reply) => {
    const query = z.object({
      alive: z.enum(['true', 'false']).optional(),
      protocol: z.string().optional(),
      country: z.string().optional(),
      unlock: z.string().optional(),
      minSpeedMBps: z.coerce.number().optional(),
      sort: z.string().optional(),
      order: z.enum(['asc', 'desc']).optional(),
      page: z.coerce.number().int().min(1).default(1),
      pageSize: z.coerce.number().int().min(1).max(500).default(50)
    }).parse(request.query)
    return sendOk(reply, store.listNodes({
      alive: query.alive == null ? undefined : query.alive === 'true',
      protocol: query.protocol,
      country: query.country,
      unlock: query.unlock,
      minSpeedMBps: query.minSpeedMBps,
      sort: query.sort,
      order: query.order,
      page: query.page,
      pageSize: query.pageSize
    }))
  })

  app.get('/api/nodes/:id', async (request, reply) => {
    const params = z.object({ id: z.string() }).parse(request.params)
    const node = store.getNode(params.id)
    if (!node) throw new HttpError(404, 'NOT_FOUND', '节点不存在')
    return sendOk(reply, node)
  })

  app.delete('/api/nodes/:id', async (request, reply) => {
    const params = z.object({ id: z.string() }).parse(request.params)
    const ok = store.deleteNode(params.id)
    if (!ok) throw new HttpError(404, 'NOT_FOUND', '节点不存在')
    return sendOk(reply, true)
  })

  app.post('/api/nodes/:id/recheck', async (request, reply) => {
    const params = z.object({ id: z.string() }).parse(request.params)
    if (!store.getNode(params.id)) throw new HttpError(404, 'NOT_FOUND', 'node not found')
    const runId = tasks.enqueue('alive', {
      nodeIds: [params.id],
      scope: 'current',
      concurrency: 1,
      timeoutMs: store.getSettings().probeTimeouts.aliveMs,
      notifyTelegram: notifyTelegramFor(store, 'pool_alive'),
      ...bodyOrEmpty(request)
    }, { priority: 'high' })
    return sendOk(reply, { runId })
  })

  app.post('/api/nodes/:id/speedtest', async (request, reply) => {
    const params = z.object({ id: z.string() }).parse(request.params)
    if (!store.getNode(params.id)) throw new HttpError(404, 'NOT_FOUND', 'node not found')
    const settings = store.getSettings()
    const runId = tasks.enqueue('speed', {
      nodeIds: [params.id],
      scope: 'current',
      concurrency: 1,
      minMBps: settings.reusablePool.minSpeedMBps,
      targetCount: 1,
      testUrl: 'https://speed.cloudflare.com/__down?bytes=10485760',
      timeoutMs: settings.probeTimeouts.speedMs,
      notifyTelegram: notifyTelegramFor(store, 'speed'),
      ...bodyOrEmpty(request)
    }, { priority: 'high' })
    return sendOk(reply, { runId })
  })

  app.post('/api/nodes/dedupe', async (request, reply) => {
    const body = z.object({
      mode: z.enum(['strict_uri', 'normalized_config', 'endpoint', 'exit_ip_after_alive'])
    }).parse(request.body)
    return sendOk(reply, store.dedupe(body.mode as DedupeMode))
  })

  app.get('/api/nodes/export', async (request, reply) => {
    const query = z.object({
      alive: z.enum(['true', 'false']).optional(),
      protocol: z.string().optional(),
      country: z.string().optional(),
      unlock: z.string().optional(),
      minSpeedMBps: z.coerce.number().optional(),
      format: z.enum(['clash', 'v2ray']).default('clash')
    }).parse(request.query)
    const nodes = store.exportNodes({
      alive: query.alive == null ? true : query.alive === 'true',
      protocol: query.protocol,
      country: query.country,
      unlock: query.unlock,
      minSpeedMBps: query.minSpeedMBps
    })
    const smartTemplate = store.getSettings().export.smartClashTemplate
    const content = query.format === 'clash'
      ? exportClashSubscription(nodes, { smartTemplate })
      : exportV2raySubscription(nodes)
    const filename = `proxynest-nodes.${query.format === 'clash' ? 'yaml' : 'txt'}`
    reply.header('Content-Type', 'application/octet-stream')
    reply.header('Content-Disposition', `attachment; filename="${filename}"`)
    return reply.send(content)
  })

  app.get('/api/reusable-nodes', async (request, reply) => {
    const query = z.object({
      keepForReprobe: z.enum(['true', 'false']).optional(),
      country: z.string().optional(),
      sort: z.string().optional(),
      order: z.enum(['asc', 'desc']).optional(),
      page: z.coerce.number().int().min(1).default(1),
      pageSize: z.coerce.number().int().min(1).max(500).default(50)
    }).parse(request.query)
    return sendOk(reply, store.listReusableNodes({
      keepForReprobe: query.keepForReprobe == null ? undefined : query.keepForReprobe === 'true',
      country: query.country,
      sort: query.sort,
      order: query.order,
      page: query.page,
      pageSize: query.pageSize
    }))
  })

  app.get('/api/reusable-nodes/:id', async (request, reply) => {
    const params = z.object({ id: z.string() }).parse(request.params)
    const node = store.getReusableNode(params.id)
    if (!node) throw new HttpError(404, 'NOT_FOUND', '优质节点不存在')
    return sendOk(reply, node)
  })

  app.patch('/api/reusable-nodes/:id', async (request, reply) => {
    const params = z.object({ id: z.string() }).parse(request.params)
    const body = z.object({
      keepForReprobe: z.boolean()
    }).parse(request.body)
    const node = store.pinReusableNode(params.id, body.keepForReprobe)
    if (!node) throw new HttpError(404, 'NOT_FOUND', '优质节点不存在')
    return sendOk(reply, node)
  })

  app.delete('/api/reusable-nodes/:id', async (request, reply) => {
    const params = z.object({ id: z.string() }).parse(request.params)
    const ok = store.deleteReusableNode(params.id)
    if (!ok) throw new HttpError(404, 'NOT_FOUND', '优质节点不存在')
    return sendOk(reply, true)
  })

  app.post('/api/reusable-nodes/:id/recheck', async (request, reply) => {
    const params = z.object({ id: z.string() }).parse(request.params)
    if (!store.getReusableNode(params.id)) throw new HttpError(404, 'NOT_FOUND', '优质节点不存在')
    const settings = store.getSettings()
    const runId = tasks.enqueue('alive', {
      poolIds: [params.id],
      includeAllPool: true,
      concurrency: Math.min(10, settings.concurrency.aliveRecommended),
      timeoutMs: settings.probeTimeouts.aliveMs,
      notifyTelegram: notifyTelegramFor(store, 'pool_alive'),
      ...bodyOrEmpty(request)
    }, { priority: 'high' })
    return sendOk(reply, { runId })
  })

  app.get('/api/reusable-nodes/export', async (request, reply) => {
    const query = z.object({
      keepForReprobe: z.enum(['true', 'false']).optional(),
      country: z.string().optional(),
      format: z.enum(['clash', 'v2ray']).default('clash')
    }).parse(request.query)
    const nodes = store.exportReusableNodes({
      keepForReprobe: query.keepForReprobe == null ? undefined : query.keepForReprobe === 'true',
      country: query.country
    })
    const smartTemplate = store.getSettings().export.smartClashTemplate
    const content = query.format === 'clash'
      ? exportClashSubscription(nodes, { smartTemplate })
      : exportV2raySubscription(nodes)
    const filename = `proxynest-reusable.${query.format === 'clash' ? 'yaml' : 'txt'}`
    reply.header('Content-Type', 'application/octet-stream')
    reply.header('Content-Disposition', `attachment; filename="${filename}"`)
    return reply.send(content)
  })

  app.post('/api/runs/full', async (request, reply) => {
    const runId = tasks.enqueue('full', buildDefaultFullParams(store, bodyOrEmpty(request)) as unknown as Record<string, unknown>)
    return sendOk(reply, { runId })
  })

  app.post('/api/runs/alive', async (request, reply) => {
    const settings = store.getSettings()
    const body = {
      scope: 'all',
      concurrency: settings.concurrency.aliveRecommended,
      timeoutMs: settings.probeTimeouts.aliveMs,
      notifyTelegram: notifyTelegramFor(store, 'pool_alive'),
      ...bodyOrEmpty(request)
    }
    const runId = tasks.enqueue('alive', body)
    return sendOk(reply, { runId })
  })

  app.post('/api/runs/speed', async (request, reply) => {
    const settings = store.getSettings()
    const body = {
      scope: 'alive',
      concurrency: settings.concurrency.speedRecommended,
      minMBps: settings.reusablePool.minSpeedMBps,
      targetCount: 30,
      testUrl: 'https://speed.cloudflare.com/__down?bytes=10485760',
      timeoutMs: settings.probeTimeouts.speedMs,
      notifyTelegram: notifyTelegramFor(store, 'speed'),
      ...bodyOrEmpty(request)
    }
    const runId = tasks.enqueue('speed', body)
    return sendOk(reply, { runId })
  })

  app.post('/api/runs/unlock', async (request, reply) => {
    const settings = store.getSettings()
    const body = {
      scope: 'alive',
      platforms: ['openai', 'youtube', 'netflix', 'disney'] as UnlockPlatform[],
      concurrency: settings.concurrency.unlockRecommended,
      timeoutMs: settings.probeTimeouts.unlockMs,
      notifyTelegram: notifyTelegramFor(store, 'unlock'),
      ...bodyOrEmpty(request)
    }
    const runId = tasks.enqueue('unlock', body)
    return sendOk(reply, { runId })
  })

  app.post('/api/runs/country-backup', async (request, reply) => {
    const body = {
      perCountry: 2,
      notifyTelegram: notifyTelegramFor(store, 'full'),
      ...bodyOrEmpty(request)
    }
    const runId = tasks.enqueue('country_backup', body)
    return sendOk(reply, { runId })
  })

  app.get('/api/runs', async (request, reply) => {
    const query = z.object({
      page: z.coerce.number().int().min(1).default(1),
      pageSize: z.coerce.number().int().min(1).max(100).default(20)
    }).parse(request.query)
    return sendOk(reply, store.listRuns(query.page, query.pageSize))
  })

  app.delete('/api/runs/history', async (_request, reply) => {
    return sendOk(reply, { deleted: store.clearRunHistory() })
  })

  app.get('/api/runs/:id', async (request, reply) => {
    const params = z.object({ id: z.string() }).parse(request.params)
    const run = store.getRun(params.id)
    if (!run) throw new HttpError(404, 'NOT_FOUND', '任务不存在')
    return sendOk(reply, run)
  })

  app.post('/api/runs/:id/cancel', async (request, reply) => {
    const params = z.object({ id: z.string() }).parse(request.params)
    const ok = tasks.cancel(params.id)
    if (!ok) throw new HttpError(404, 'NOT_FOUND', '任务不存在或已结束')
    return sendOk(reply, true)
  })

  app.post('/api/runs/:id/pause', async (request, reply) => {
    const params = z.object({ id: z.string() }).parse(request.params)
    const ok = tasks.pause(params.id)
    if (!ok) throw new HttpError(404, 'NOT_FOUND', '任务不存在或不可暂停')
    return sendOk(reply, true)
  })

  app.post('/api/runs/:id/resume', async (request, reply) => {
    const params = z.object({ id: z.string() }).parse(request.params)
    const ok = tasks.resume(params.id)
    if (!ok) throw new HttpError(404, 'NOT_FOUND', '任务不存在或不可继续')
    return sendOk(reply, true)
  })

  app.get('/api/runs/:id/events', async (request, reply) => {
    const params = z.object({ id: z.string() }).parse(request.params)
    const run = store.getRun(params.id)
    if (!run) throw new HttpError(404, 'NOT_FOUND', '任务不存在')
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive'
    })
    let closed = false
    let unsubscribe: () => void = () => undefined
    let subscribed = false
    let cleanupAfterSubscribe = false
    const heartbeat = setInterval(() => {
      if (!closed) reply.raw.write(': ping\n\n')
    }, 30000)
    const cleanup = () => {
      if (closed) return
      closed = true
      clearInterval(heartbeat)
      if (subscribed) {
        unsubscribe()
      } else {
        cleanupAfterSubscribe = true
      }
    }
    const write = (progress: unknown) => {
      if (closed) return
      reply.raw.write(`event: progress\ndata: ${JSON.stringify(progress)}\n\n`)
      if (
        progress &&
        typeof progress === 'object' &&
        ['success', 'failed', 'cancelled'].includes(String((progress as { status?: unknown }).status))
      ) {
        cleanup()
        reply.raw.end()
      }
    }
    unsubscribe = tasks.subscribe(params.id, write)
    subscribed = true
    if (cleanupAfterSubscribe) unsubscribe()
    request.raw.on('close', cleanup)
  })

  app.get('/api/artifacts', async (request, reply) => {
    return sendOk(reply, {
      items: withRequestArtifactUrls(store.listArtifacts(), request, store.getSettings().publicBaseUrl)
    })
  })

  app.get('/api/settings', async (_request, reply) => {
    return sendOk(reply, store.getPublicSettings())
  })

  app.patch('/api/settings', async (request, reply) => {
    const body = bodyOrEmpty(request)
    const schedule = body.schedule as Record<string, unknown> | undefined
    const nextScheduleEnabled =
      schedule?.enabled === undefined ? store.getSettings().schedule.enabled : Boolean(schedule.enabled)
    const nextCron =
      typeof schedule?.cron === 'string' ? schedule.cron : store.getSettings().schedule.cron
    if (nextScheduleEnabled && !cron.validate(nextCron)) {
      throw new HttpError(400, 'BAD_CRON', '定时任务 cron 表达式无效')
    }
    if (schedule && Object.prototype.hasOwnProperty.call(schedule, 'tasks') && !Array.isArray(schedule.tasks)) {
      throw new HttpError(400, 'BAD_SCHEDULE', '定时任务列表必须是数组')
    }
    if (Array.isArray(schedule?.tasks)) {
      for (const item of schedule.tasks) {
        const entry = item as Record<string, unknown>
        if (entry.enabled && typeof entry.cron === 'string' && !cron.validate(entry.cron)) {
          throw new HttpError(400, 'BAD_CRON', `定时任务 ${String(entry.id ?? '')} cron 表达式无效`)
        }
      }
    }
    if (
      schedule &&
      Object.prototype.hasOwnProperty.call(schedule, 'runHistoryRetentionDays') &&
      (
        !Number.isFinite(Number(schedule.runHistoryRetentionDays)) ||
        Number(schedule.runHistoryRetentionDays) < 0
      )
    ) {
      throw new HttpError(400, 'BAD_HISTORY_RETENTION', '历史任务保留天数必须是 0 或正数')
    }
    const geoipPatch = body.geoip as Record<string, unknown> | undefined
    if (geoipPatch?.updateCron && !cron.validate(String(geoipPatch.updateCron))) {
      throw new HttpError(400, 'BAD_CRON', 'GeoIP 更新 cron 表达式无效')
    }
    const next = store.patchSettings(body)
    store.pruneRunsByAge(next.schedule.runHistoryRetentionDays)
    applySchedule()
    if (body.export && typeof body.export === 'object') {
      try {
        artifacts.generateStandardArtifacts()
      } catch {
        // Non-fatal if artifacts cannot be regenerated immediately.
      }
    }
    return sendOk(reply, store.getPublicSettings())
  })

  // ==================== 订阅分发管理与公开访问 ====================

  app.get('/api/shares', async (request, reply) => {
    const publicBaseUrl = store.getSettings().publicBaseUrl
    const items = withRequestShareUrls(store.listShares(), request, publicBaseUrl).map((share) => ({
      ...share,
      nodeCount: artifacts.getNodesForTarget(share.targetType, share.maxNodes).length
    }))
    return sendOk(reply, { items })
  })

  app.post('/api/shares', async (request, reply) => {
    const schema = z.object({
      name: z.string().trim().min(1, '请填写分发名称').max(100),
      targetType: shareTargetSchema,
      smartTemplate: z.boolean().optional(),
      maxNodes: z.number().int().min(1).max(10000).nullable().optional(),
      enabled: z.boolean().optional(),
      expiresAt: z.string().datetime({ offset: true }).nullable().optional(),
      maxAccessCount: z.number().int().min(1).max(1000000).nullable().optional(),
      note: z.string().max(500).nullable().optional()
    })
    const body = schema.parse(request.body)
    const created = store.createShare(body)
    const [decorated] = withRequestShareUrls([created], request, store.getSettings().publicBaseUrl)
    return sendOk(reply, {
      ...decorated,
      nodeCount: artifacts.getNodesForTarget(created.targetType, created.maxNodes).length
    })
  })

  app.patch('/api/shares/:id', async (request, reply) => {
    const params = z.object({ id: z.string().min(1) }).parse(request.params)
    const schema = z.object({
      name: z.string().trim().min(1).max(100).optional(),
      targetType: shareTargetSchema.optional(),
      smartTemplate: z.boolean().optional(),
      maxNodes: z.number().int().min(1).max(10000).nullable().optional(),
      enabled: z.boolean().optional(),
      expiresAt: z.string().datetime({ offset: true }).nullable().optional(),
      maxAccessCount: z.number().int().min(1).max(1000000).nullable().optional(),
      note: z.string().max(500).nullable().optional()
    })
    const body = schema.parse(request.body)
    const updated = store.updateShare(params.id, body)
    if (!updated) throw new HttpError(404, 'NOT_FOUND', '分发链接不存在')
    const [decorated] = withRequestShareUrls([updated], request, store.getSettings().publicBaseUrl)
    return sendOk(reply, {
      ...decorated,
      nodeCount: artifacts.getNodesForTarget(updated.targetType, updated.maxNodes).length
    })
  })

  app.delete('/api/shares/:id', async (request, reply) => {
    const params = z.object({ id: z.string().min(1) }).parse(request.params)
    const ok = store.deleteShare(params.id)
    if (!ok) throw new HttpError(404, 'NOT_FOUND', '分发链接不存在')
    return sendOk(reply, true)
  })

  app.post('/api/shares/:id/rotate', async (request, reply) => {
    const params = z.object({ id: z.string().min(1) }).parse(request.params)
    const updated = store.rotateShareToken(params.id)
    if (!updated) throw new HttpError(404, 'NOT_FOUND', '分发链接不存在')
    const [decorated] = withRequestShareUrls([updated], request, store.getSettings().publicBaseUrl)
    return sendOk(reply, {
      ...decorated,
      nodeCount: artifacts.getNodesForTarget(updated.targetType, updated.maxNodes).length
    })
  })

  const serveShare = async (
    request: FastifyRequest,
    reply: FastifyReply,
    token: string,
    fileParam?: string
  ) => {
    const clientIp = request.ip || 'unknown'
    const limit = publicTokenLimiter.check(clientIp)
    if (!limit.allowed) {
      reply.header('Retry-After', String(limit.retryAfterSec))
      throw new HttpError(429, 'TOO_MANY_REQUESTS', `请求过于频繁，请在 ${limit.retryAfterSec} 秒后重试`)
    }
    const share = store.getShareByToken(token)
    if (!share) {
      publicTokenLimiter.recordInvalid(clientIp)
      throw new HttpError(404, 'NOT_FOUND', '订阅链接不存在')
    }
    if (!share.enabled) {
      throw new HttpError(403, 'SHARE_DISABLED', '该分发链接已被禁用')
    }
    if (share.expiresAt && new Date(share.expiresAt).getTime() <= Date.now()) {
      throw new HttpError(410, 'SHARE_EXPIRED', '该分发链接已过期')
    }
    if (share.maxAccessCount != null && share.maxAccessCount > 0 && share.accessCount >= share.maxAccessCount) {
      throw new HttpError(403, 'SHARE_EXHAUSTED', '该分发链接已达最大访问次数')
    }

    const query = z.object({
      format: z.string().optional(),
      download: z.string().optional()
    }).parse(request.query)
    const format = detectShareFormat(
      fileParam,
      query.format,
      typeof request.headers['user-agent'] === 'string' ? request.headers['user-agent'] : undefined
    )
    const nodes = artifacts.getNodesForTarget(share.targetType, share.maxNodes)
    const content = format === 'clash'
      ? exportClashSubscription(nodes, { smartTemplate: share.smartTemplate })
      : exportV2raySubscription(nodes)
    store.recordShareAccess(share.id)

    const expireSec = share.expiresAt ? Math.floor(new Date(share.expiresAt).getTime() / 1000) : null
    const userInfo = expireSec != null
      ? `upload=0; download=0; total=0; expire=${expireSec}`
      : 'upload=0; download=0; total=0'
    const ext = format === 'clash' ? 'yaml' : 'txt'
    const forceDownload = query.download === '1' || query.download === 'true'
    reply.header('Cache-Control', 'no-store')
    reply.header('Profile-Title', `base64:${Buffer.from(share.name, 'utf8').toString('base64')}`)
    reply.header('Subscription-Userinfo', userInfo)
    reply.header('Content-Type', 'text/plain; charset=utf-8')
    reply.header('Content-Disposition', forceDownload ? `attachment; filename="proxynest-share.${ext}"` : 'inline')
    return reply.send(content)
  }

  app.get('/share/:token', async (request, reply) => {
    const params = z.object({ token: z.string().min(1) }).parse(request.params)
    return serveShare(request, reply, params.token)
  })

  app.get('/share/:token/:file', async (request, reply) => {
    const params = z.object({ token: z.string().min(1), file: z.string().min(1) }).parse(request.params)
    return serveShare(request, reply, params.token, params.file)
  })

  // ==================== 一键备份与导入 ====================

  app.get('/api/backup/export', async (request, reply) => {
    const query = z.object({
      includeSecrets: z.enum(['true', 'false']).optional(),
      includeAliveNodes: z.enum(['true', 'false']).optional()
    }).parse(request.query)
    const payload = store.exportBackup({
      includeSecrets: query.includeSecrets === 'true',
      includeAliveNodes: query.includeAliveNodes === 'true'
    })
    const filename = `proxynest-backup-${formatTimestampForFilename()}.json`
    reply.header('Cache-Control', 'no-store')
    reply.header('Content-Type', 'application/json; charset=utf-8')
    reply.header('Content-Disposition', `attachment; filename="${filename}"`)
    return reply.send(JSON.stringify(payload, null, 2))
  })

  app.post('/api/backup/import', { bodyLimit: 25 * 1024 * 1024 }, async (request, reply) => {
    const sectionSchema = z.enum(['settings', 'sources', 'shares', 'reusablePool', 'aliveNodes'])
    const schema = z.object({
      mode: z.enum(['merge', 'replace']).default('merge'),
      sections: z.array(sectionSchema).min(1, '请至少选择一个导入模块'),
      payload: z.object({
        schemaVersion: z.literal(1),
        exportedAt: z.string(),
        app: z.literal('proxynest'),
        includesSecrets: z.boolean().default(false),
        includesAliveNodes: z.boolean().default(false),
        settings: z.record(z.unknown()).optional(),
        sources: z.array(z.record(z.unknown())).optional(),
        shares: z.array(z.record(z.unknown())).optional(),
        reusablePool: z.array(z.record(z.unknown())).optional(),
        aliveNodes: z.array(z.record(z.unknown())).optional()
      })
    })
    const body = schema.parse(request.body)
    const result = store.importBackup(
      body.payload as unknown as BackupPayload,
      {
        mode: body.mode,
        sections: body.sections as BackupImportSection[]
      }
    )
    applySchedule()
    try {
      artifacts.generateStandardArtifacts()
    } catch {
      // 导入后产物重建失败不阻断返回
    }
    return sendOk(reply, result)
  })

  app.post('/api/settings/sub-token/regenerate', async (request, reply) => {
    store.regenerateSubToken()
    artifacts.generateStandardArtifacts()
    return sendOk(reply, {
      items: withRequestArtifactUrls(store.listArtifacts(), request, store.getSettings().publicBaseUrl)
    })
  })

  app.post('/api/settings/telegram/test', async (_request, reply) => {
    await telegram.sendTest()
    return sendOk(reply, true)
  })

  app.post('/api/settings/geoip/update', async (_request, reply) => {
    const result = await runGeoIpUpdate()
    if (result.error) throw new HttpError(502, 'GEOIP_UPDATE_FAILED', result.error)
    return sendOk(reply, {
      ...result,
      settings: store.getPublicSettings()
    })
  })

  app.get('/sub/:token/*', async (request, reply) => {
    const clientIp = request.ip || 'unknown'
    const limit = publicTokenLimiter.check(clientIp)
    if (!limit.allowed) {
      reply.header('Retry-After', String(limit.retryAfterSec))
      throw new HttpError(429, 'TOO_MANY_REQUESTS', `请求过于频繁，请在 ${limit.retryAfterSec} 秒后重试`)
    }
    const params = z.object({
      token: z.string(),
      '*': z.string()
    }).parse(request.params)
    const artifact = artifacts.readPublicArtifact(params.token, params['*'])
    if (!artifact) {
      publicTokenLimiter.recordInvalid(clientIp)
      throw new HttpError(404, 'NOT_FOUND', 'Not found')
    }
    const query = z.object({ download: z.string().optional() }).parse(request.query)
    const forceDownload = query.download === '1' || query.download === 'true'
    const fallbackName = path.basename(artifact.filePath) || 'subscription.txt'
    reply.header('Cache-Control', 'no-store')
    reply.header('Content-Type', artifact.contentType)
    reply.header('Content-Disposition', forceDownload ? `attachment; filename="${fallbackName}"` : 'inline')
    return reply.send(fs.createReadStream(artifact.filePath))
  })

  app.setNotFoundHandler((request, reply) => {
    const pathname = pathnameOf(request.url)
    if (
      request.method === 'GET' &&
      !pathname.startsWith('/api/') &&
      !pathname.startsWith('/sub/') &&
      !pathname.startsWith('/share/') &&
      fs.existsSync(webIndexPath)
    ) {
      return reply.type('text/html; charset=utf-8').send(fs.createReadStream(webIndexPath))
    }
    return reply.status(404).send({
      ok: false,
      error: {
        code: 'NOT_FOUND',
        message: 'Not found'
      }
    })
  })

  const close = async () => {
    for (const task of scheduledTasks) task.stop()
    await app.close()
    db.close()
    process.exit(0)
  }
  process.once('SIGINT', close)
  process.once('SIGTERM', close)

  applySchedule()
  await app.listen({ host: config.host, port: config.port })
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
