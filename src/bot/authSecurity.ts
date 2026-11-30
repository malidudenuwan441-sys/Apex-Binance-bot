import type { Request } from 'express';

interface AttemptBucket {
  failures: number;
  windowStart: number;
  lockedUntil: number;
  lockoutCount: number;
  burstCount: number;
  burstStart: number;
  lastSeenAt: number;
}

export interface LockCheckResult {
  allowed: boolean;
  retryAfterSeconds: number;
  reason?: string;
}

export interface FailureResult {
  locked: boolean;
  retryAfterSeconds: number;
  remainingAttempts: number;
}

const LOCKOUT_SCHEDULE_SEC = [60, 120, 300, 900, 1800];
const MAX_BUCKETS = 2000;
const STALE_BUCKET_MS = 60 * 60_000;

export function getClientIp(req: Request): string {
  const raw = req.ip || req.socket?.remoteAddress || 'unknown';
  return raw.replace(/^::ffff:/, '').slice(0, 128) || 'unknown';
}

export async function sleepAuthDelay(ms = 350): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export class BruteForceGuard {
  private readonly buckets = new Map<string, AttemptBucket>();
  private globalFailures = 0;
  private globalWindowStart = 0;
  private globalLockedUntil = 0;

  private readonly maxFailures: number;
  private readonly failureWindowMs: number;
  private readonly burstLimit: number;
  private readonly burstWindowMs: number;
  private readonly enableGlobalShield: boolean;

  constructor(options?: {
    maxFailures?: number;
    failureWindowMs?: number;
    burstLimit?: number;
    burstWindowMs?: number;
    enableGlobalShield?: boolean;
  }) {
    this.maxFailures = options?.maxFailures ?? 5;
    this.failureWindowMs = options?.failureWindowMs ?? 15 * 60_000;
    this.burstLimit = options?.burstLimit ?? 15;
    this.burstWindowMs = options?.burstWindowMs ?? 60_000;
    this.enableGlobalShield = options?.enableGlobalShield ?? true;
  }

  private pruneIfNeeded(now: number): void {
    if (this.buckets.size < MAX_BUCKETS) {
      return;
    }
    for (const [key, b] of this.buckets.entries()) {
      if (now - b.lastSeenAt > STALE_BUCKET_MS && b.lockedUntil <= now) {
        this.buckets.delete(key);
      }
    }
    while (this.buckets.size >= MAX_BUCKETS) {
      const oldestKey = this.buckets.keys().next().value;
      if (!oldestKey) break;
      this.buckets.delete(oldestKey);
    }
  }

  private getOrCreateBucket(ip: string, now: number): AttemptBucket {
    let bucket = this.buckets.get(ip);
    if (!bucket) {
      this.pruneIfNeeded(now);
      bucket = {
        failures: 0,
        windowStart: now,
        lockedUntil: 0,
        lockoutCount: 0,
        burstCount: 0,
        burstStart: now,
        lastSeenAt: now,
      };
      this.buckets.set(ip, bucket);
    }
    return bucket;
  }

  checkAllowed(ip: string, includeGlobal = true): LockCheckResult {
    const now = Date.now();
    const bucket = this.getOrCreateBucket(ip, now);
    bucket.lastSeenAt = now;

    if (bucket.lockedUntil > now) {
      const retryAfterSeconds = Math.max(1, Math.ceil((bucket.lockedUntil - now) / 1000));
      return {
        allowed: false,
        retryAfterSeconds,
        reason: `Too many failed attempts. Try again in ${retryAfterSeconds}s.`,
      };
    }

    if (includeGlobal && this.enableGlobalShield && this.globalLockedUntil > now) {
      const retryAfterSeconds = Math.max(1, Math.ceil((this.globalLockedUntil - now) / 1000));
      return {
        allowed: false,
        retryAfterSeconds,
        reason: `Passcode login temporarily cooled down for ${retryAfterSeconds}s due to repeated invalid attempts.`,
      };
    }

    if (now - bucket.burstStart > this.burstWindowMs) {
      bucket.burstStart = now;
      bucket.burstCount = 0;
    }
    bucket.burstCount += 1;

    if (bucket.burstCount > this.burstLimit) {
      const retryAfterSeconds = Math.max(1, Math.ceil((bucket.burstStart + this.burstWindowMs - now) / 1000));
      return {
        allowed: false,
        retryAfterSeconds,
        reason: `Too many requests from this IP. Wait ${retryAfterSeconds}s.`,
      };
    }

    return { allowed: true, retryAfterSeconds: 0 };
  }

  recordFailure(ip: string, countTowardGlobal = true): FailureResult {
    const now = Date.now();
    const bucket = this.getOrCreateBucket(ip, now);
    bucket.lastSeenAt = now;

    if (now - bucket.windowStart > this.failureWindowMs) {
      bucket.windowStart = now;
      bucket.failures = 0;
      bucket.lockoutCount = 0;
    }

    bucket.failures += 1;

    if (countTowardGlobal && this.enableGlobalShield) {
      if (now - this.globalWindowStart > 10 * 60_000) {
        this.globalWindowStart = now;
        this.globalFailures = 0;
      }
      this.globalFailures += 1;
      if (this.globalFailures >= 20) {
        this.globalLockedUntil = Math.max(this.globalLockedUntil, now + 30_000);
        this.globalFailures = 0;
        this.globalWindowStart = now;
      }
    }

    if (bucket.failures >= this.maxFailures) {
      const idx = Math.min(bucket.lockoutCount, LOCKOUT_SCHEDULE_SEC.length - 1);
      const lockoutSec = LOCKOUT_SCHEDULE_SEC[idx];
      bucket.lockoutCount += 1;
      bucket.failures = 0;
      bucket.windowStart = now;
      bucket.lockedUntil = now + lockoutSec * 1000;
      return {
        locked: true,
        retryAfterSeconds: lockoutSec,
        remainingAttempts: 0,
      };
    }

    return {
      locked: false,
      retryAfterSeconds: 0,
      remainingAttempts: Math.max(1, this.maxFailures - bucket.failures),
    };
  }

  recordSuccess(ip: string): void {
    const now = Date.now();
    const bucket = this.buckets.get(ip);
    if (bucket) {
      bucket.failures = 0;
      bucket.lockoutCount = 0;
      bucket.lockedUntil = 0;
      bucket.burstCount = 0;
      bucket.windowStart = now;
      bucket.lastSeenAt = now;
    }
    this.globalFailures = 0;
    this.globalLockedUntil = 0;
  }
}
