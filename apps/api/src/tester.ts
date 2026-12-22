import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { fetch as undiciFetch, ProxyAgent } from 'undici'
import YAML from 'yaml'
import type { AppConfig } from './config'
import { toClashProxy } from './codec'
import type { AppSettings, NodeEntity, ProxyProtocol, SecurityCheck, UnlockPlatform, UnlockResult } from './types'
import { abortError, newId, nowIso, runLimited, throwIfAborted, withTimeoutSignal } from './utils'

export type AliveProbe = {
  alive: boolean
  latencyMs: number | null
  exitIp: string | null
  countryHint?: string | null
  security?: SecurityCheck
  detail?: string
}

export type SpeedProbe = {
  bps: number
  ttfbMs?: number
  detail?: string
  security?: SecurityCheck
}

export interface ProbeEngine {
  supportsProxyTests: boolean
  testAlive(node: NodeEntity, timeoutMs: number, signal?: AbortSignal): Promise<AliveProbe>
  testAliveMany?(
    nodes: NodeEntity[],
    timeoutMs: number,
    concurrency: number,
    signal: AbortSignal | undefined,
    onResult: (node: NodeEntity, result: AliveProbe) => Promise<void> | void,
    onActive?: (node: NodeEntity, active: boolean) => Promise<void> | void
  ): Promise<void>
  testSpeed(node: NodeEntity, testUrl: string, timeoutMs: number, signal?: AbortSignal): Promise<SpeedProbe>
  testSpeedMany?(
    nodes: NodeEntity[],
    testUrl: string,
    timeoutMs: number,
    concurrency: number,
    signal: AbortSignal | undefined,
    onResult: (node: NodeEntity, result: SpeedProbe) => Promise<void> | void,
    onActive?: (node: NodeEntity, active: boolean) => Promise<void> | void,
    shouldStop?: () => boolean
  ): Promise<void>
  testUnlock(node: NodeEntity, platform: UnlockPlatform, timeoutMs: number, signal?: AbortSignal): Promise<UnlockResult>
  testUnlockMany?(
    nodes: NodeEntity[],
    platforms: UnlockPlatform[],
    timeoutMs: number,
    concurrency: number,
    signal: AbortSignal | undefined,
    onResult: (node: NodeEntity, platform: UnlockPlatform, result: UnlockResult) => Promise<void> | void,
    onActive?: (node: NodeEntity, platform: UnlockPlatform, active: boolean) => Promise<void> | void
  ): Promise<void>
}

export const createProbeEngine = (config: AppConfig, getSettings: () => AppSettings): ProbeEngine => {
  if (config.mihomoBin && fs.existsSync(config.mihomoBin)) return new MihomoProbeEngine(config, getSettings)
  return new TcpFallbackProbeEngine()
}

const UDP_ONLY_PROTOCOLS = new Set<ProxyProtocol>(['hysteria', 'hysteria2', 'tuic', 'wireguard'])
const OPENAI_BLOCKED_COUNTRIES = new Set(['CN', 'HK', 'MO', 'RU', 'BY', 'IR', 'KP', 'SY', 'CU'])
const YOUTUBE_BLOCKED_COUNTRIES = new Set(['CN', 'RU', 'BY', 'KP', 'IR'])
const tlsRiskPattern = /certificate|cert_|self.?signed|unable to verify|tls|ssl|x509|handshake|ERR_CERT/i

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const isAbortError = (error: unknown): boolean => error instanceof Error && error.name === 'AbortError'

const securityFromError = (error: unknown): SecurityCheck | undefined => {
  const detail = errorMessage(error)
  if (!tlsRiskPattern.test(detail)) return undefined
  return {
    risk: 'suspicious',
    detail: `HTTPS certificate validation failed: ${detail}`,
    checkedAt: nowIso()
  }
}

const tcpReachable = (host: string, port: number, timeoutMs: number, signal?: AbortSignal): Promise<{ ok: boolean; latencyMs: number | null }> => {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError())
      return
    }
    const started = Date.now()
    const socket = net.createConnection({ host, port })
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    }
    const abort = () => {
      cleanup()
      socket.destroy()
      reject(abortError())
    }
    const timer = setTimeout(() => {
      cleanup()
      socket.destroy()
      resolve({ ok: false, latencyMs: null })
    }, timeoutMs)
    signal?.addEventListener('abort', abort, { once: true })
    socket.once('connect', () => {
      cleanup()
      socket.destroy()
      resolve({ ok: true, latencyMs: Date.now() - started })
    })
    socket.once('error', () => {
      cleanup()
      resolve({ ok: false, latencyMs: null })
    })
  })
}

/**
 * Download sample bytes over a streaming HTTP response and measure pure transfer throughput after headers/first chunk.
 */
const readTimedDownloadSample = async (
  res: Response,
  headersAt: number,
  requestStart: number,
  maxBytes: number,
  maxWindowMs: number,
  signal?: AbortSignal
): Promise<{ bps: number; ttfbMs: number }> => {
  const ttfbMs = Math.max(1, headersAt - requestStart)
  if (!res.body) {
    const buffer = await res.arrayBuffer()
    const received = Math.min(buffer.byteLength, maxBytes)
    const elapsedSec = Math.max(0.05, (Date.now() - headersAt) / 1000)
    return { bps: Math.round(received / elapsedSec), ttfbMs }
  }
  const reader = res.body.getReader()
  let received = 0
  let firstChunkAt = 0
  let firstChunkBytes = 0
  const deadline = headersAt + maxWindowMs
  try {
    while (received < maxBytes) {
      throwIfAborted(signal)
      const now = Date.now()
      if (received > 0 && now >= deadline) break
      const remainingMs = Math.max(200, deadline - now)
      const readResult = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((resolve) => setTimeout(() => resolve({ done: true, value: undefined }), remainingMs))
      ])
      if (readResult.done) break
      const value = readResult.value
      if (!value || !value.byteLength) continue
      const take = Math.min(value.byteLength, maxBytes - received)
      if (firstChunkAt === 0) {
        firstChunkAt = Date.now()
        firstChunkBytes = take
      }
      received += take
      if (Date.now() >= deadline) break
    }
    await reader.cancel().catch(() => undefined)
  } finally {
    reader.releaseLock()
  }

  const endAt = Date.now()
  if (received <= 0) return { bps: 0, ttfbMs }

  // Exclude first-chunk arrival jitter when sustained streaming occurred (>= 250ms and > first chunk)
  const sustainedMs = endAt - firstChunkAt
  if (firstChunkAt > 0 && received > firstChunkBytes && sustainedMs >= 250) {
    const sustainedBytes = received - firstChunkBytes
    return {
      bps: Math.round(sustainedBytes / (sustainedMs / 1000)),
      ttfbMs
    }
  }
  const fallbackSec = Math.max(0.05, (endAt - headersAt) / 1000)
  return {
    bps: Math.round(received / fallbackSec),
    ttfbMs
  }
}

const browserHeaders = (): Record<string, string> => ({
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,*/*;q=0.7',
  'Accept-Language': 'en-US,en;q=0.9'
})

const fetchViaMixedPort = async (
  mixedPort: number,
  url: string,
  timeoutMs: number,
  signal?: AbortSignal,
  headers: Record<string, string> = browserHeaders()
): Promise<{ status: number; finalUrl: string; text: string }> => {
  throwIfAborted(signal)
  const agent = new ProxyAgent(`http://127.0.0.1:${mixedPort}`)
  try {
    const res = await undiciFetch(url, {
      dispatcher: agent,
      headers,
      redirect: 'follow',
      signal: withTimeoutSignal(timeoutMs, signal)
    })
    const text = await res.text()
    return { status: res.status, finalUrl: res.url || url, text }
  } finally {
    await agent.close().catch(() => undefined)
  }
}

const probeTraceViaPort = async (
  mixedPort: number,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<{ exitIp: string | null; countryHint: string | null; security?: SecurityCheck }> => {
  const endpoints: Array<{
    url: string
    parse: (text: string, status: number) => { exitIp: string | null; countryHint: string | null; valid: boolean }
  }> = [
    {
      url: 'https://www.cloudflare.com/cdn-cgi/trace',
      parse: (text, status) => {
        const ip = /^ip=(.+)$/m.exec(text)?.[1]?.trim() || null
        const loc = /^loc=([A-Z]{2})$/m.exec(text)?.[1]?.trim() || null
        return { exitIp: ip, countryHint: loc, valid: status >= 200 && status < 300 && Boolean(ip) }
      }
    },
    {
      url: 'https://api.ipify.org?format=json',
      parse: (text, status) => {
        try {
          const ip = (JSON.parse(text) as { ip?: string }).ip || null
          return { exitIp: ip, countryHint: null, valid: status >= 200 && status < 300 && Boolean(ip) }
        } catch {
          return { exitIp: null, countryHint: null, valid: false }
        }
      }
    }
  ]

  let sawTlsError: SecurityCheck | undefined
  for (const endpoint of endpoints) {
    throwIfAborted(signal)
    try {
      const res = await fetchViaMixedPort(mixedPort, endpoint.url, timeoutMs, signal)
      const parsed = endpoint.parse(res.text, res.status)
      if (parsed.valid) {
        return {
          exitIp: parsed.exitIp,
          countryHint: parsed.countryHint,
          security: {
            risk: 'safe',
            detail: `HTTPS trace ok via ${endpoint.url}`,
            checkedAt: nowIso()
          }
        }
      }
    } catch (error) {
      if (isAbortError(error) && signal?.aborted) throw error
      sawTlsError = sawTlsError ?? securityFromError(error)
    }
  }
  return { exitIp: null, countryHint: null, security: sawTlsError }
}

const probeSpeedViaPort = async (
  mixedPort: number,
  testUrl: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<SpeedProbe> => {
  throwIfAborted(signal)
  const agent = new ProxyAgent(`http://127.0.0.1:${mixedPort}`)
  try {
    const requestStart = Date.now()
    const res = await undiciFetch(testUrl, {
      dispatcher: agent,
      headers: browserHeaders(),
      signal: withTimeoutSignal(timeoutMs, signal)
    })
    const headersAt = Date.now()
    if (!res.ok) throw new Error(`speed test HTTP ${res.status}`)
    const sampleWindowMs = Math.min(5000, Math.max(2500, timeoutMs - (headersAt - requestStart)))
    const { bps, ttfbMs } = await readTimedDownloadSample(
      res,
      headersAt,
      requestStart,
      10 * 1024 * 1024,
      sampleWindowMs,
      signal
    )
    const isHttps = testUrl.toLowerCase().startsWith('https://')
    return {
      bps,
      ttfbMs,
      detail: `ttfb ${ttfbMs}ms`,
      security: isHttps ? { risk: 'safe', detail: `HTTPS speedtest ok`, checkedAt: nowIso() } : undefined
    }
  } catch (error) {
    if (isAbortError(error) && signal?.aborted) throw error
    return {
      bps: 0,
      detail: errorMessage(error),
      security: securityFromError(error)
    }
  } finally {
    await agent.close().catch(() => undefined)
  }
}

const probeUnlockViaPort = async (
  mixedPort: number,
  platform: UnlockPlatform,
  targetUrl: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<UnlockResult> => {
  const checkedAt = nowIso()
  try {
    if (platform === 'openai') {
      const isDefaultChatGpt = /chatgpt\.com|openai\.com/i.test(targetUrl)
      if (isDefaultChatGpt) {
        const [traceRes, apiRes] = await Promise.allSettled([
          fetchViaMixedPort(mixedPort, 'https://chatgpt.com/cdn-cgi/trace', Math.min(timeoutMs, 8000), signal),
          fetchViaMixedPort(mixedPort, 'https://api.openai.com/v1/models', Math.min(timeoutMs, 8000), signal)
        ])
        let region: string | undefined
        if (traceRes.status === 'fulfilled') {
          region = /^loc=([A-Z]{2})$/m.exec(traceRes.value.text)?.[1]
        }
        if (region && OPENAI_BLOCKED_COUNTRIES.has(region)) {
          return { available: false, region, detail: `blocked region ${region}`, checkedAt }
        }
        if (apiRes.status === 'fulfilled') {
          const text = apiRes.value.text
          const status = apiRes.value.status
          const unsupported = /unsupported_country|not available in your country/i.test(text)
          if (unsupported) {
            return { available: false, region, detail: `API HTTP ${status} unsupported_country`, checkedAt }
          }
          if (status === 401 || (status >= 200 && status < 400)) {
            return { available: true, region, detail: `API HTTP ${status}${region ? ` ${region}` : ''}`, checkedAt }
          }
        }
      }

      const res = await fetchViaMixedPort(mixedPort, targetUrl, timeoutMs, signal)
      const region = /^loc=([A-Z]{2})$/m.exec(res.text)?.[1] ?? /loc=([A-Z]{2})/.exec(res.text)?.[1]
      const hardFailure =
        /unsupported|not available in your country|unable to load site|ERR_CONNECTION_CLOSED|this site can'?t be reached|无法访问此页面/i.test(
          res.text
        ) || (region ? OPENAI_BLOCKED_COUNTRIES.has(region) : false)
      const cloudflareChallenge = /cloudflare|cf-chl|challenge-platform|turnstile|checking your browser/i.test(res.text)
      const looksLikeChatGptPage = /chatgpt|openai|auth0|__next|challenge-platform|cf-wrapper/i.test(res.text)
      const available =
        !hardFailure &&
        ((res.status >= 200 && res.status < 400 && (looksLikeChatGptPage || cloudflareChallenge)) ||
          (res.status === 403 && cloudflareChallenge))
      return {
        available,
        region,
        detail: `HTTP ${res.status} ${targetUrl}${region ? ` ${region}` : ''}${hardFailure ? ' blocked' : cloudflareChallenge ? ' cf-challenge' : looksLikeChatGptPage ? ' ok-page' : ' unexpected'}`,
        checkedAt
      }
    }

    if (platform === 'youtube') {
      const res = await fetchViaMixedPort(mixedPort, targetUrl, timeoutMs, signal)
      const region =
        /"INNERTUBE_CONTEXT_GL"\s*:\s*"([A-Z]{2})"/.exec(res.text)?.[1] ??
        /"countryCode"\s*:\s*"([A-Z]{2})"/.exec(res.text)?.[1] ??
        /gl=([A-Z]{2})/.exec(res.finalUrl)?.[1]
      const blocked =
        /premium is not available in your country|not available in your country/i.test(res.text) ||
        (region ? YOUTUBE_BLOCKED_COUNTRIES.has(region) : false)
      return {
        available: res.status >= 200 && res.status < 400 && !blocked,
        region,
        detail: `HTTP ${res.status}${region ? ` ${region}` : ''}${blocked ? ' blocked' : ''}`,
        checkedAt
      }
    }

    if (platform === 'netflix') {
      const isDefaultUrl = /netflix\.com\/title\/80018499/i.test(targetUrl)
      const primaryUrl = isDefaultUrl ? 'https://www.netflix.com/title/70143836' : targetUrl
      const res = await fetchViaMixedPort(mixedPort, primaryUrl, timeoutMs, signal)
      const titleTag = /<title[^>]*>([^<]+)<\/title>/i.exec(res.text)?.[1] ?? ''
      const region =
        /netflix\.com\/([a-z]{2})(?:-[a-z]{2})?\//i.exec(res.finalUrl)?.[1]?.toUpperCase() ??
        /"countryCode"\s*:\s*"([A-Z]{2})"/.exec(res.text)?.[1]
      const geoBlocked =
        res.status === 403 ||
        /netflix\.com\/unsupported|nses-500|Oh no!|proxy|unblocker|not available in your country/i.test(res.text) ||
        /Not Available/i.test(titleTag)

      if (geoBlocked) {
        return { available: false, region, detail: `HTTP ${res.status} geo-blocked`, checkedAt }
      }
      if (res.status >= 200 && res.status < 400 && /netflix/i.test(titleTag) && !/Pardon the interruption/i.test(res.text)) {
        return { available: true, region, detail: `HTTP ${res.status} full${region ? ` ${region}` : ''}`, checkedAt }
      }
      // Fallback check for Netflix Originals-only unlock when non-original title returns 404
      if (isDefaultUrl && res.status === 404) {
        const origRes = await fetchViaMixedPort(mixedPort, 'https://www.netflix.com/title/80018499', timeoutMs, signal)
        const origTitle = /<title[^>]*>([^<]+)<\/title>/i.exec(origRes.text)?.[1] ?? ''
        const origBlocked =
          origRes.status === 403 ||
          /unsupported|Oh no!|Not Available/i.test(origTitle) ||
          /Pardon the interruption/i.test(origRes.text)
        const origOk = origRes.status >= 200 && origRes.status < 400 && !origBlocked
        return {
          available: origOk,
          region,
          detail: origOk ? `HTTP ${origRes.status} originals-only${region ? ` ${region}` : ''}` : `HTTP ${origRes.status} blocked`,
          checkedAt
        }
      }
      return {
        available: false,
        region,
        detail: `HTTP ${res.status} ${res.status === 404 ? 'unavailable' : 'unexpected'}`,
        checkedAt
      }
    }

    // Disney+
    const res = await fetchViaMixedPort(mixedPort, targetUrl, timeoutMs, signal)
    const titleTag = /<title[^>]*>([^<]+)<\/title>/i.exec(res.text)?.[1] ?? ''
    const redirectedBlocked = /unavailable|unsupported/i.test(res.finalUrl)
    const htmlBlocked = /service is unavailable in your region|not available in your region|unsupported location/i.test(titleTag)
    const region =
      /disneyplus\.com\/([a-z]{2}-[a-z]{2}|[a-z]{2})\//i.exec(res.finalUrl)?.[1]?.slice(-2).toUpperCase()
    const available = res.status >= 200 && res.status < 400 && !redirectedBlocked && !htmlBlocked
    return {
      available,
      region,
      detail: `HTTP ${res.status}${region ? ` ${region}` : ''}${available ? '' : ' blocked'}`,
      checkedAt
    }
  } catch (error) {
    if (isAbortError(error) && signal?.aborted) throw error
    return {
      available: false,
      detail: errorMessage(error),
      checkedAt
    }
  }
}

class TcpFallbackProbeEngine implements ProbeEngine {
  supportsProxyTests = false

  async testAlive(node: NodeEntity, timeoutMs: number, signal?: AbortSignal): Promise<AliveProbe> {
    throwIfAborted(signal)
    const res = await tcpReachable(node.server, node.port, timeoutMs, signal)
    return {
      alive: res.ok,
      latencyMs: res.latencyMs,
      exitIp: null,
      detail: 'mihomo not configured; used TCP reachability fallback'
    }
  }

  async testSpeed(_node: NodeEntity, _testUrl: string, _timeoutMs: number, signal?: AbortSignal): Promise<SpeedProbe> {
    throwIfAborted(signal)
    return { bps: 0, detail: 'mihomo not configured; speed test skipped' }
  }

  async testUnlock(_node: NodeEntity, platform: UnlockPlatform, _timeoutMs: number, signal?: AbortSignal): Promise<UnlockResult> {
    throwIfAborted(signal)
    return {
      available: false,
      detail: `mihomo not configured; ${platform} unlock test skipped`,
      checkedAt: nowIso()
    }
  }
}

class MihomoProbeEngine implements ProbeEngine {
  supportsProxyTests = true
  private portCursor = 0

  constructor(
    private readonly config: AppConfig,
    private readonly getSettings: () => AppSettings
  ) {
    fs.mkdirSync(config.mihomoDir, { recursive: true })
  }

  async testAlive(node: NodeEntity, timeoutMs: number, signal?: AbortSignal): Promise<AliveProbe> {
    return this.withRuntime(node, timeoutMs, signal, async (runtime) => {
      const started = Date.now()
      const delay = await runtime.delay(timeoutMs, signal)
      if (delay < 0) {
        return { alive: false, latencyMs: null, exitIp: null, detail: 'mihomo delay failed' }
      }
      const trace = await probeTraceViaPort(runtime.mixedPort, Math.min(timeoutMs, 5000), signal)
      return {
        alive: true,
        latencyMs: delay >= 0 ? delay : Date.now() - started,
        exitIp: trace.exitIp,
        countryHint: trace.countryHint,
        security: trace.security,
        detail: 'mihomo'
      }
    })
  }

  async testAliveMany(
    nodes: NodeEntity[],
    timeoutMs: number,
    concurrency: number,
    signal: AbortSignal | undefined,
    onResult: (node: NodeEntity, result: AliveProbe) => Promise<void> | void,
    onActive?: (node: NodeEntity, active: boolean) => Promise<void> | void
  ): Promise<void> {
    if (!nodes.length) return
    const tcpNodes = nodes.filter((node) => !UDP_ONLY_PROTOCOLS.has(node.protocol))
    const udpNodes = nodes.filter((node) => UDP_ONLY_PROTOCOLS.has(node.protocol))
    const tcpPassed: NodeEntity[] = []

    if (tcpNodes.length) {
      const tcpConcurrency = Math.min(600, Math.max(200, concurrency * 2))
      const tcpTimeout = Math.min(3500, timeoutMs)
      await runLimited(tcpNodes, tcpConcurrency, async (node) => {
        throwIfAborted(signal)
        await onActive?.(node, true)
        try {
          const res = await tcpReachable(node.server, node.port, tcpTimeout, signal)
          if (res.ok) {
            tcpPassed.push(node)
          } else {
            await onResult(node, {
              alive: false,
              latencyMs: null,
              exitIp: null,
              detail: 'tcp unreachable'
            })
          }
        } finally {
          await onActive?.(node, false)
        }
      }, () => Boolean(signal?.aborted))
    }

    const candidates = [...tcpPassed, ...udpNodes]
    if (!candidates.length) return

    const batchWorkers = candidates.length >= 1200 ? 4 : candidates.length >= 300 ? 2 : 1
    const chunkSize = Math.max(120, Math.min(450, Math.ceil(candidates.length / batchWorkers)))
    const chunks = this.chunk(candidates, chunkSize)
    const perBatchConcurrency = Math.max(1, Math.ceil(Math.max(1, concurrency) / Math.min(batchWorkers, chunks.length)))
    await runLimited(chunks, Math.min(batchWorkers, chunks.length), async (chunk) => {
      await this.testAliveChunk(chunk, timeoutMs, perBatchConcurrency, signal, onResult, onActive)
    }, () => Boolean(signal?.aborted))
  }

  private async testAliveChunk(
    nodes: NodeEntity[],
    timeoutMs: number,
    concurrency: number,
    signal: AbortSignal | undefined,
    onResult: (node: NodeEntity, result: AliveProbe) => Promise<void> | void,
    onActive?: (node: NodeEntity, active: boolean) => Promise<void> | void
  ): Promise<void> {
    if (!nodes.length) return
    const slotCount = Math.min(16, Math.max(2, Math.ceil(nodes.length / 15)))
    const ports = this.reservePorts(slotCount)
    const runtime = new MihomoBatchRuntime(this.config, nodes, ports.mixedPorts, ports.controllerPort)
    const startupTimeout = Math.max(15000, Math.min(45000, timeoutMs + nodes.length * 10))
    const delayTimeout = Math.min(timeoutMs, 12000)

    try {
      throwIfAborted(signal)
      try {
        await runtime.start(startupTimeout, signal)
      } catch (error) {
        if (isAbortError(error)) throw error
        if (nodes.length > 30) {
          const mid = Math.ceil(nodes.length / 2)
          await runLimited(
            [nodes.slice(0, mid), nodes.slice(mid)],
            2,
            async (chunk) => this.testAliveChunk(chunk, timeoutMs, concurrency, signal, onResult, onActive),
            () => Boolean(signal?.aborted)
          )
          return
        }
        await runLimited(nodes, Math.max(1, Math.min(concurrency, nodes.length, 12)), async (node) => {
          throwIfAborted(signal)
          await onActive?.(node, true)
          try {
            const result = await this.testAlive(node, timeoutMs, signal)
            await onResult(node, result)
          } catch (singleError) {
            if (isAbortError(singleError)) throw singleError
            await onResult(node, { alive: false, latencyMs: null, exitIp: null, detail: errorMessage(singleError) })
          } finally {
            await onActive?.(node, false)
          }
        }, () => Boolean(signal?.aborted))
        return
      }

      const aliveNodes: Array<{ node: NodeEntity; delay: number }> = []
      await runLimited(nodes, Math.min(concurrency, 120), async (node) => {
        throwIfAborted(signal)
        await onActive?.(node, true)
        try {
          const delay = await runtime.delay(node.id, delayTimeout, signal)
          if (delay >= 0) {
            aliveNodes.push({ node, delay })
          } else {
            await onResult(node, { alive: false, latencyMs: null, exitIp: null, detail: 'mihomo delay timeout' })
          }
        } catch (error) {
          if (isAbortError(error)) throw error
          await onResult(node, { alive: false, latencyMs: null, exitIp: null, detail: errorMessage(error) })
        } finally {
          await onActive?.(node, false)
        }
      }, () => Boolean(signal?.aborted))

      // Resolve Exit IP + Country Hint + HTTPS security concurrently using warm listener slots
      let cursor = 0
      await Promise.all(
        Array.from({ length: Math.min(slotCount, aliveNodes.length) }, async (_, slotIdx) => {
          const port = runtime.slotPort(slotIdx)
          while (cursor < aliveNodes.length && !signal?.aborted) {
            const item = aliveNodes[cursor++]
            await onActive?.(item.node, true)
            try {
              await runtime.selectSlot(slotIdx, item.node.id, timeoutMs, signal)
              const trace = await probeTraceViaPort(port, Math.min(timeoutMs, 4500), signal)
              await onResult(item.node, {
                alive: true,
                latencyMs: item.delay,
                exitIp: trace.exitIp,
                countryHint: trace.countryHint,
                security: trace.security,
                detail: 'mihomo batch'
              })
            } catch (error) {
              if (isAbortError(error)) throw error
              await onResult(item.node, {
                alive: true,
                latencyMs: item.delay,
                exitIp: null,
                detail: `mihomo batch (trace skip: ${errorMessage(error)})`
              })
            } finally {
              await onActive?.(item.node, false)
            }
          }
        })
      )
    } finally {
      runtime.stop()
    }
  }

  async testSpeed(node: NodeEntity, testUrl: string, timeoutMs: number, signal?: AbortSignal): Promise<SpeedProbe> {
    return this.withRuntime(node, timeoutMs, signal, async (runtime) => {
      return probeSpeedViaPort(runtime.mixedPort, testUrl, timeoutMs, signal)
    })
  }

  async testSpeedMany(
    nodes: NodeEntity[],
    testUrl: string,
    timeoutMs: number,
    concurrency: number,
    signal: AbortSignal | undefined,
    onResult: (node: NodeEntity, result: SpeedProbe) => Promise<void> | void,
    onActive?: (node: NodeEntity, active: boolean) => Promise<void> | void,
    shouldStop?: () => boolean
  ): Promise<void> {
    if (!nodes.length) return
    const slotCount = Math.max(1, Math.min(16, Math.max(1, concurrency), nodes.length))
    const chunks = this.chunk(nodes, 300)
    for (const chunk of chunks) {
      if (shouldStop?.() || signal?.aborted) break
      const activeSlots = Math.min(slotCount, chunk.length)
      const ports = this.reservePorts(activeSlots)
      const runtime = new MihomoBatchRuntime(this.config, chunk, ports.mixedPorts, ports.controllerPort)
      const startupTimeout = Math.max(15000, Math.min(45000, timeoutMs + chunk.length * 10))
      try {
        try {
          await runtime.start(startupTimeout, signal)
        } catch (error) {
          if (isAbortError(error)) throw error
          await runLimited(chunk, Math.min(4, chunk.length), async (node) => {
            if (shouldStop?.()) return
            throwIfAborted(signal)
            await onActive?.(node, true)
            try {
              const result = await this.testSpeed(node, testUrl, timeoutMs, signal)
              await onResult(node, result)
            } catch (singleError) {
              if (isAbortError(singleError)) throw singleError
              await onResult(node, { bps: 0, detail: errorMessage(singleError), security: securityFromError(singleError) })
            } finally {
              await onActive?.(node, false)
            }
          }, () => Boolean(signal?.aborted) || Boolean(shouldStop?.()))
          continue
        }

        let cursor = 0
        await Promise.all(
          Array.from({ length: activeSlots }, async (_, slotIdx) => {
            const port = runtime.slotPort(slotIdx)
            while (cursor < chunk.length && !shouldStop?.() && !signal?.aborted) {
              const node = chunk[cursor++]
              await onActive?.(node, true)
              try {
                await runtime.selectSlot(slotIdx, node.id, timeoutMs, signal)
                const res = await probeSpeedViaPort(port, testUrl, timeoutMs, signal)
                await onResult(node, res)
              } catch (error) {
                if (isAbortError(error)) throw error
                await onResult(node, {
                  bps: 0,
                  detail: errorMessage(error),
                  security: securityFromError(error)
                })
              } finally {
                await onActive?.(node, false)
              }
            }
          })
        )
      } finally {
        runtime.stop()
      }
    }
  }

  async testUnlock(node: NodeEntity, platform: UnlockPlatform, timeoutMs: number, signal?: AbortSignal): Promise<UnlockResult> {
    const targetUrl = this.getSettings().unlockTest[platform]
    return this.withRuntime(node, timeoutMs, signal, async (runtime) => {
      return probeUnlockViaPort(runtime.mixedPort, platform, targetUrl, timeoutMs, signal)
    })
  }

  async testUnlockMany(
    nodes: NodeEntity[],
    platforms: UnlockPlatform[],
    timeoutMs: number,
    concurrency: number,
    signal: AbortSignal | undefined,
    onResult: (node: NodeEntity, platform: UnlockPlatform, result: UnlockResult) => Promise<void> | void,
    onActive?: (node: NodeEntity, platform: UnlockPlatform, active: boolean) => Promise<void> | void
  ): Promise<void> {
    if (!nodes.length || !platforms.length) return
    const slotCount = Math.max(1, Math.min(24, Math.max(1, concurrency), nodes.length))
    const chunks = this.chunk(nodes, 300)
    const unlockUrls = this.getSettings().unlockTest

    for (const chunk of chunks) {
      if (signal?.aborted) break
      const activeSlots = Math.min(slotCount, chunk.length)
      const ports = this.reservePorts(activeSlots)
      const runtime = new MihomoBatchRuntime(this.config, chunk, ports.mixedPorts, ports.controllerPort)
      const startupTimeout = Math.max(15000, Math.min(45000, timeoutMs + chunk.length * 10))
      try {
        try {
          await runtime.start(startupTimeout, signal)
        } catch (error) {
          if (isAbortError(error)) throw error
          await runLimited(chunk, Math.min(8, chunk.length), async (node) => {
            throwIfAborted(signal)
            for (const platform of platforms) {
              await onActive?.(node, platform, true)
              try {
                const result = await this.testUnlock(node, platform, timeoutMs, signal)
                await onResult(node, platform, result)
              } finally {
                await onActive?.(node, platform, false)
              }
            }
          }, () => Boolean(signal?.aborted))
          continue
        }

        let cursor = 0
        await Promise.all(
          Array.from({ length: activeSlots }, async (_, slotIdx) => {
            const port = runtime.slotPort(slotIdx)
            while (cursor < chunk.length && !signal?.aborted) {
              const node = chunk[cursor++]
              try {
                await runtime.selectSlot(slotIdx, node.id, timeoutMs, signal)
                await Promise.all(
                  platforms.map(async (platform) => {
                    await onActive?.(node, platform, true)
                    try {
                      const res = await probeUnlockViaPort(port, platform, unlockUrls[platform], timeoutMs, signal)
                      await onResult(node, platform, res)
                    } catch (error) {
                      if (isAbortError(error)) throw error
                      await onResult(node, platform, {
                        available: false,
                        detail: errorMessage(error),
                        checkedAt: nowIso()
                      })
                    } finally {
                      await onActive?.(node, platform, false)
                    }
                  })
                )
              } catch (selectError) {
                if (isAbortError(selectError)) throw selectError
                for (const platform of platforms) {
                  await onResult(node, platform, {
                    available: false,
                    detail: errorMessage(selectError),
                    checkedAt: nowIso()
                  })
                }
              }
            }
          })
        )
      } finally {
        runtime.stop()
      }
    }
  }

  private chunk<T>(items: T[], size: number): T[][] {
    const chunks: T[][] = []
    for (let index = 0; index < items.length; index += size) {
      chunks.push(items.slice(index, index + size))
    }
    return chunks
  }

  private async withRuntime<T>(
    node: NodeEntity,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    fn: (runtime: MihomoRuntime) => Promise<T>
  ): Promise<T> {
    const ports = this.reservePorts(1)
    const runtime = new MihomoRuntime(this.config, node, ports.mixedPorts[0], ports.controllerPort)
    try {
      throwIfAborted(signal)
      await runtime.start(timeoutMs, signal)
      throwIfAborted(signal)
      return await fn(runtime)
    } finally {
      runtime.stop()
    }
  }

  private reservePorts(mixedCount: number): { mixedPorts: number[]; controllerPort: number } {
    const span = Math.max(1, mixedCount)
    if (this.portCursor + span > 4000) {
      this.portCursor = 0
    }
    const baseOffset = this.portCursor
    this.portCursor += span + 1
    const mixedPorts = Array.from({ length: span }, (_, idx) => this.config.mihomoBasePort + baseOffset + idx)
    const controllerPort = this.config.mihomoBaseControllerPort + baseOffset
    return { mixedPorts, controllerPort }
  }
}

class MihomoRuntime {
  private proc: ChildProcessWithoutNullStreams | null = null
  private outputTail = ''
  private procExit: { code: number | null; signal: NodeJS.Signals | null } | null = null
  private procError: Error | null = null
  private readonly name: string
  private readonly workDir: string
  private readonly configPath: string

  constructor(
    private readonly config: AppConfig,
    private readonly node: NodeEntity,
    readonly mixedPort: number,
    private readonly controllerPort: number
  ) {
    this.name = `ProxyNest-${node.id}`
    this.workDir = path.join(config.mihomoDir, newId('probe'))
    this.configPath = path.join(this.workDir, 'config.yaml')
  }

  async start(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal)
    fs.mkdirSync(this.workDir, { recursive: true })
    const proxy = toClashProxy(this.node)
    if (!proxy) throw new Error(`node ${this.node.id} cannot be converted to mihomo proxy`)
    proxy.name = this.name
    const config = {
      'mixed-port': this.mixedPort,
      'allow-lan': false,
      mode: 'rule',
      'log-level': 'silent',
      'external-controller': `127.0.0.1:${this.controllerPort}`,
      secret: this.config.mihomoApiSecret,
      proxies: [proxy],
      'proxy-groups': [
        {
          name: 'ProxyNest',
          type: 'select',
          proxies: [this.name]
        }
      ],
      rules: ['MATCH,ProxyNest']
    }
    fs.writeFileSync(this.configPath, YAML.stringify(config), 'utf8')
    this.proc = spawn(this.config.mihomoBin, ['-f', this.configPath, '-d', this.workDir], {
      env: directEnv(),
      windowsHide: true
    })
    this.proc.stdout.on('data', (chunk) => this.captureOutput(chunk))
    this.proc.stderr.on('data', (chunk) => this.captureOutput(chunk))
    this.proc.once('exit', (code, sig) => {
      this.procExit = { code, signal: sig }
    })
    this.proc.once('error', (error) => {
      this.procError = error
    })
    await this.waitReady(timeoutMs, signal)
  }

  stop(): void {
    if (this.proc && !this.proc.killed) {
      this.proc.kill()
    }
    try {
      fs.rmSync(this.workDir, { recursive: true, force: true })
    } catch {
      // Best effort cleanup only.
    }
  }

  async delay(timeoutMs: number, signal?: AbortSignal): Promise<number> {
    throwIfAborted(signal)
    const url = `${this.controllerUrl()}/proxies/${encodeURIComponent(this.name)}/delay?timeout=${timeoutMs}&url=${encodeURIComponent('http://www.gstatic.com/generate_204')}`
    const res = await undiciFetch(url, { headers: this.headers(), signal: withTimeoutSignal(timeoutMs + 1000, signal) })
    if (!res.ok) return -1
    const json = (await res.json()) as { delay?: number }
    return typeof json.delay === 'number' ? json.delay : -1
  }

  private async waitReady(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + timeoutMs
    let lastError: unknown
    while (Date.now() < deadline) {
      throwIfAborted(signal)
      this.throwProcessFailure('mihomo did not become ready', lastError)
      try {
        const res = await undiciFetch(`${this.controllerUrl()}/version`, {
          headers: this.headers(),
          signal: withTimeoutSignal(500, signal)
        })
        if (res.ok) return
      } catch (error) {
        lastError = error
      }
      await sleepWithSignal(120, signal)
    }
    this.throwProcessFailure('mihomo did not become ready', lastError)
    throw new Error(`mihomo did not become ready: ${lastError instanceof Error ? lastError.message : 'timeout'}`)
  }

  private captureOutput(chunk: Buffer | string): void {
    this.outputTail = `${this.outputTail}${String(chunk)}`.slice(-4000)
  }

  private throwProcessFailure(prefix: string, lastError?: unknown): void {
    if (this.procError) {
      throw new Error(`${prefix}: ${this.procError.message}${this.outputDetail(lastError)}`)
    }
    if (this.procExit) {
      const exitText = this.procExit.signal
        ? `exited by signal ${this.procExit.signal}`
        : `exited with code ${this.procExit.code ?? 'unknown'}`
      throw new Error(`${prefix}: mihomo ${exitText}${this.outputDetail(lastError)}`)
    }
  }

  private outputDetail(lastError?: unknown): string {
    const parts: string[] = []
    if (lastError instanceof Error) parts.push(`last controller error: ${lastError.message}`)
    const tail = this.outputTail.trim().replace(/\s+/g, ' ')
    if (tail) parts.push(`mihomo output: ${tail}`)
    return parts.length ? `; ${parts.join('; ')}` : ''
  }

  private controllerUrl(): string {
    return `http://127.0.0.1:${this.controllerPort}`
  }

  private headers(): Record<string, string> {
    return { Authorization: `Bearer ${this.config.mihomoApiSecret}` }
  }
}

class MihomoBatchRuntime {
  private proc: ChildProcessWithoutNullStreams | null = null
  private outputTail = ''
  private procExit: { code: number | null; signal: NodeJS.Signals | null } | null = null
  private procError: Error | null = null
  private readonly workDir: string
  private readonly configPath: string
  private readonly names = new Map<string, string>()

  constructor(
    private readonly config: AppConfig,
    private readonly nodes: NodeEntity[],
    private readonly mixedPorts: number[],
    private readonly controllerPort: number
  ) {
    this.workDir = path.join(config.mihomoDir, newId('probe_batch'))
    this.configPath = path.join(this.workDir, 'config.yaml')
  }

  slotPort(slotIdx: number): number {
    return this.mixedPorts[slotIdx] ?? this.mixedPorts[0]
  }

  async start(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal)
    fs.mkdirSync(this.workDir, { recursive: true })
    const proxies = this.nodes.flatMap((node, index) => {
      const proxy = toClashProxy(node)
      if (!proxy) return []
      const name = `ProxyNest-${index}-${node.id}`
      this.names.set(node.id, name)
      proxy.name = name
      return [proxy]
    })
    if (!proxies.length) throw new Error('no nodes can be converted to mihomo proxies')
    const proxyNames = proxies.map((proxy) => String(proxy.name))

    const listeners = this.mixedPorts.map((port, idx) => ({
      name: `slot-${idx}`,
      type: 'mixed',
      listen: '127.0.0.1',
      port,
      proxy: `Slot-${idx}`
    }))
    const proxyGroups = this.mixedPorts.map((_, idx) => ({
      name: `Slot-${idx}`,
      type: 'select',
      proxies: proxyNames
    }))

    const config = {
      'allow-lan': false,
      mode: 'rule',
      'log-level': 'silent',
      'external-controller': `127.0.0.1:${this.controllerPort}`,
      secret: this.config.mihomoApiSecret,
      listeners,
      proxies,
      'proxy-groups': proxyGroups,
      rules: ['MATCH,Slot-0']
    }
    fs.writeFileSync(this.configPath, YAML.stringify(config), 'utf8')
    this.proc = spawn(this.config.mihomoBin, ['-f', this.configPath, '-d', this.workDir], {
      env: directEnv(),
      windowsHide: true
    })
    this.proc.stdout.on('data', (chunk) => this.captureOutput(chunk))
    this.proc.stderr.on('data', (chunk) => this.captureOutput(chunk))
    this.proc.once('exit', (code, sig) => {
      this.procExit = { code, signal: sig }
    })
    this.proc.once('error', (error) => {
      this.procError = error
    })
    await this.waitReady(timeoutMs, signal)
  }

  stop(): void {
    if (this.proc && !this.proc.killed) {
      this.proc.kill()
    }
    try {
      fs.rmSync(this.workDir, { recursive: true, force: true })
    } catch {
      // Best effort cleanup only.
    }
  }

  async delay(nodeId: string, timeoutMs: number, signal?: AbortSignal): Promise<number> {
    throwIfAborted(signal)
    const name = this.names.get(nodeId)
    if (!name) return -1
    const url = `${this.controllerUrl()}/proxies/${encodeURIComponent(name)}/delay?timeout=${timeoutMs}&url=${encodeURIComponent('http://www.gstatic.com/generate_204')}`
    const res = await undiciFetch(url, { headers: this.headers(), signal: withTimeoutSignal(timeoutMs + 1000, signal) })
    if (!res.ok) return -1
    const json = (await res.json()) as { delay?: number }
    return typeof json.delay === 'number' ? json.delay : -1
  }

  async selectSlot(slotIdx: number, nodeId: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal)
    const name = this.names.get(nodeId)
    if (!name) throw new Error(`node ${nodeId} is not loaded in mihomo batch`)
    const res = await undiciFetch(`${this.controllerUrl()}/proxies/Slot-${slotIdx}`, {
      method: 'PUT',
      headers: {
        ...this.headers(),
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ name }),
      signal: withTimeoutSignal(Math.min(timeoutMs, 3000), signal)
    })
    if (!res.ok) throw new Error(`select proxy HTTP ${res.status}`)
  }

  private async waitReady(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + timeoutMs
    let lastError: unknown
    while (Date.now() < deadline) {
      throwIfAborted(signal)
      this.throwProcessFailure('mihomo batch did not become ready', lastError)
      try {
        const res = await undiciFetch(`${this.controllerUrl()}/version`, {
          headers: this.headers(),
          signal: withTimeoutSignal(500, signal)
        })
        if (res.ok) return
      } catch (error) {
        lastError = error
      }
      await sleepWithSignal(120, signal)
    }
    this.throwProcessFailure('mihomo batch did not become ready', lastError)
    throw new Error(`mihomo batch did not become ready: ${lastError instanceof Error ? lastError.message : 'timeout'}`)
  }

  private captureOutput(chunk: Buffer | string): void {
    this.outputTail = `${this.outputTail}${String(chunk)}`.slice(-4000)
  }

  private throwProcessFailure(prefix: string, lastError?: unknown): void {
    if (this.procError) {
      throw new Error(`${prefix}: ${this.procError.message}${this.outputDetail(lastError)}`)
    }
    if (this.procExit) {
      const exitText = this.procExit.signal
        ? `exited by signal ${this.procExit.signal}`
        : `exited with code ${this.procExit.code ?? 'unknown'}`
      throw new Error(`${prefix}: mihomo ${exitText}${this.outputDetail(lastError)}`)
    }
  }

  private outputDetail(lastError?: unknown): string {
    const parts: string[] = []
    if (lastError instanceof Error) parts.push(`last controller error: ${lastError.message}`)
    const tail = this.outputTail.trim().replace(/\s+/g, ' ')
    if (tail) parts.push(`mihomo output: ${tail}`)
    return parts.length ? `; ${parts.join('; ')}` : ''
  }

  private controllerUrl(): string {
    return `http://127.0.0.1:${this.controllerPort}`
  }

  private headers(): Record<string, string> {
    return { Authorization: `Bearer ${this.config.mihomoApiSecret}` }
  }
}

const directEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env }
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    delete env[key]
  }
  return env
}

const sleepWithSignal = async (ms: number, signal?: AbortSignal): Promise<void> => {
  throwIfAborted(signal)
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
    const abort = () => {
      cleanup()
      reject(abortError())
    }
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    }
    signal?.addEventListener('abort', abort, { once: true })
  })
}
