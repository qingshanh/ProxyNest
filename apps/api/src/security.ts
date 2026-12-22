import crypto from 'node:crypto';
import type { FastifyRequest } from 'fastify';

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function timingSafeStringEqual(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function sanitizePlainObject<T = unknown>(input: T): T {
  if (Array.isArray(input)) {
    return input.map((item) => sanitizePlainObject(item)) as unknown as T;
  }
  if (!input || typeof input !== 'object') {
    return input;
  }
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (DANGEROUS_KEYS.has(key)) {
      continue;
    }
    result[key] = sanitizePlainObject(value);
  }
  return result as T;
}

export function isSecureRequest(request: FastifyRequest): boolean {
  const xfProto = String(request.headers['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  if (xfProto === 'https') {
    return true;
  }
  if (xfProto === 'http') {
    return false;
  }
  return request.protocol === 'https';
}

function normalizeOrigin(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

export function isOriginAllowed(
  origin: string | undefined,
  requestHost: string | undefined,
  publicBaseUrl: string | undefined,
  extraAllowed: string[] = []
): boolean {
  if (!origin) {
    return true;
  }
  const normalizedOrigin = normalizeOrigin(origin);
  if (!normalizedOrigin) {
    return false;
  }

  let originUrl: URL;
  try {
    originUrl = new URL(normalizedOrigin);
  } catch {
    return false;
  }

  if (requestHost && originUrl.host.toLowerCase() === requestHost.trim().toLowerCase()) {
    return true;
  }

  if (publicBaseUrl) {
    const normalizedBase = normalizeOrigin(publicBaseUrl);
    if (normalizedBase && normalizedBase === normalizedOrigin) {
      return true;
    }
  }

  for (const candidate of extraAllowed) {
    const normalizedCandidate = normalizeOrigin(candidate.trim());
    if (normalizedCandidate && normalizedCandidate === normalizedOrigin) {
      return true;
    }
  }

  // 允许本地 Vite 开发服务器直接联调
  const hostname = originUrl.hostname.toLowerCase();
  if ((hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]') && originUrl.port === '5173') {
    return true;
  }

  return false;
}

interface FailureRecord {
  count: number;
  firstFailedAt: number;
  lockedUntil: number;
}

export interface RateLimitCheckResult {
  allowed: boolean;
  retryAfterSec: number;
}

export class LoginRateLimiter {
  private readonly ipRecords = new Map<string, FailureRecord>();
  private readonly comboRecords = new Map<string, FailureRecord>();
  private readonly maxAttempts: number;
  private readonly windowMs: number;
  private readonly lockMs: number;
  private lastCleanupAt = 0;

  constructor(options?: { maxAttempts?: number; windowMs?: number; lockMs?: number }) {
    this.maxAttempts = options?.maxAttempts ?? 5;
    this.windowMs = options?.windowMs ?? 15 * 60 * 1000;
    this.lockMs = options?.lockMs ?? 15 * 60 * 1000;
  }

  private getKeyIp(ip: string): string {
    return ip.trim() || 'unknown';
  }

  private getKeyCombo(ip: string, username: string): string {
    return `${this.getKeyIp(ip)}::${username.trim().toLowerCase()}`;
  }

  private cleanup(now: number): void {
    if (now - this.lastCleanupAt < 60_000) {
      return;
    }
    this.lastCleanupAt = now;
    const expireBefore = now - this.windowMs;
    for (const map of [this.ipRecords, this.comboRecords]) {
      for (const [key, rec] of map.entries()) {
        if (rec.lockedUntil <= now && rec.firstFailedAt < expireBefore) {
          map.delete(key);
        }
      }
    }
  }

  private checkMap(map: Map<string, FailureRecord>, key: string, now: number): RateLimitCheckResult {
    const rec = map.get(key);
    if (!rec) {
      return { allowed: true, retryAfterSec: 0 };
    }
    if (rec.lockedUntil > now) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((rec.lockedUntil - now) / 1000))
      };
    }
    if (now - rec.firstFailedAt > this.windowMs) {
      map.delete(key);
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  private recordMap(map: Map<string, FailureRecord>, key: string, now: number): void {
    const existing = map.get(key);
    if (!existing || now - existing.firstFailedAt > this.windowMs) {
      map.set(key, {
        count: 1,
        firstFailedAt: now,
        lockedUntil: this.maxAttempts <= 1 ? now + this.lockMs : 0
      });
      return;
    }
    existing.count += 1;
    if (existing.count >= this.maxAttempts) {
      existing.lockedUntil = now + this.lockMs;
    }
  }

  check(ip: string, username: string): RateLimitCheckResult {
    const now = Date.now();
    this.cleanup(now);
    const ipCheck = this.checkMap(this.ipRecords, this.getKeyIp(ip), now);
    const comboCheck = this.checkMap(this.comboRecords, this.getKeyCombo(ip, username), now);
    if (!ipCheck.allowed || !comboCheck.allowed) {
      return {
        allowed: false,
        retryAfterSec: Math.max(ipCheck.retryAfterSec, comboCheck.retryAfterSec)
      };
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  recordFailure(ip: string, username: string): RateLimitCheckResult {
    const now = Date.now();
    this.cleanup(now);
    this.recordMap(this.ipRecords, this.getKeyIp(ip), now);
    this.recordMap(this.comboRecords, this.getKeyCombo(ip, username), now);
    return this.check(ip, username);
  }

  recordSuccess(ip: string, username: string): void {
    this.ipRecords.delete(this.getKeyIp(ip));
    this.comboRecords.delete(this.getKeyCombo(ip, username));
  }
}

export class PublicTokenRateLimiter {
  private readonly records = new Map<string, FailureRecord>();
  private readonly maxAttempts: number;
  private readonly windowMs: number;
  private readonly lockMs: number;
  private lastCleanupAt = 0;

  constructor(options?: { maxAttempts?: number; windowMs?: number; lockMs?: number }) {
    this.maxAttempts = options?.maxAttempts ?? 20;
    this.windowMs = options?.windowMs ?? 5 * 60 * 1000;
    this.lockMs = options?.lockMs ?? 5 * 60 * 1000;
  }

  private cleanup(now: number): void {
    if (now - this.lastCleanupAt < 60_000) {
      return;
    }
    this.lastCleanupAt = now;
    const expireBefore = now - this.windowMs;
    for (const [key, rec] of this.records.entries()) {
      if (rec.lockedUntil <= now && rec.firstFailedAt < expireBefore) {
        this.records.delete(key);
      }
    }
  }

  check(ip: string): RateLimitCheckResult {
    const now = Date.now();
    this.cleanup(now);
    const key = ip.trim() || 'unknown';
    const rec = this.records.get(key);
    if (!rec) {
      return { allowed: true, retryAfterSec: 0 };
    }
    if (rec.lockedUntil > now) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((rec.lockedUntil - now) / 1000))
      };
    }
    if (now - rec.firstFailedAt > this.windowMs) {
      this.records.delete(key);
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  recordInvalid(ip: string): void {
    const now = Date.now();
    this.cleanup(now);
    const key = ip.trim() || 'unknown';
    const existing = this.records.get(key);
    if (!existing || now - existing.firstFailedAt > this.windowMs) {
      this.records.set(key, {
        count: 1,
        firstFailedAt: now,
        lockedUntil: this.maxAttempts <= 1 ? now + this.lockMs : 0
      });
      return;
    }
    existing.count += 1;
    if (existing.count >= this.maxAttempts) {
      existing.lockedUntil = now + this.lockMs;
    }
  }
}
