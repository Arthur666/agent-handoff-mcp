import crypto from "node:crypto";

/**
 * 常量时间字符串比对（先 SHA-256 归一化长度，避免时序侧信道泄露）
 */
export function timingSafeStringEqual(a: string, b: string): boolean {
  const hashA = crypto.createHash("sha256").update(a, "utf8").digest();
  const hashB = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * 严格校验 Authorization: Bearer <token>
 */
export function verifyBearerToken(authHeader: string | undefined, expectedToken: string | null): boolean {
  if (!expectedToken || !authHeader) return false;
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  if (!match?.[1]) return false;
  return timingSafeStringEqual(match[1], expectedToken);
}

export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  /** 被拒绝时距窗口重置的秒数（向上取整，至少 1） */
  retryAfterSec: number;
}

export interface FixedWindowRateLimiterOptions {
  /** 每个 key 在一个窗口内允许的请求数 */
  limit: number;
  /** 窗口长度（毫秒），默认 60s */
  windowMs?: number;
  /** 内存表最多保存的 key 数，超出时先清理过期项、再淘汰最早写入的 key，防止被海量 IP 撑爆内存 */
  maxKeys?: number;
  /** 可注入时钟，便于测试 */
  now?: () => number;
}

/**
 * 零依赖、有界内存的固定窗口限流器（面向 e2-micro 小内存实例）。
 * - 不使用定时器：在 hit() 时按窗口周期惰性清理过期 key；
 * - 容量封顶 maxKeys：满载时先清过期项，仍满则淘汰最早插入的 key。
 */
export class FixedWindowRateLimiter {
  private readonly buckets = new Map<string, { count: number; windowStart: number }>();
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly now: () => number;
  private lastSweep: number;

  constructor(options: FixedWindowRateLimiterOptions) {
    this.limit = Math.max(1, Math.floor(options.limit));
    this.windowMs = Math.max(1, Math.floor(options.windowMs ?? 60_000));
    this.maxKeys = Math.max(1, Math.floor(options.maxKeys ?? 1024));
    this.now = options.now ?? Date.now;
    this.lastSweep = this.now();
  }

  get size(): number {
    return this.buckets.size;
  }

  private sweep(now: number): void {
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.windowStart >= this.windowMs) {
        this.buckets.delete(key);
      }
    }
    this.lastSweep = now;
  }

  hit(key: string): RateLimitDecision {
    const now = this.now();
    if (now - this.lastSweep >= this.windowMs) {
      this.sweep(now);
    }

    let bucket = this.buckets.get(key);
    if (bucket && now - bucket.windowStart >= this.windowMs) {
      this.buckets.delete(key);
      bucket = undefined;
    }
    if (!bucket) {
      if (this.buckets.size >= this.maxKeys) {
        this.sweep(now);
        while (this.buckets.size >= this.maxKeys) {
          const oldest = this.buckets.keys().next();
          if (oldest.done) break;
          this.buckets.delete(oldest.value);
        }
      }
      bucket = { count: 0, windowStart: now };
      this.buckets.set(key, bucket);
    }

    if (bucket.count >= this.limit) {
      const retryAfterMs = bucket.windowStart + this.windowMs - now;
      return { allowed: false, remaining: 0, retryAfterSec: Math.max(1, Math.ceil(retryAfterMs / 1000)) };
    }
    bucket.count += 1;
    return { allowed: true, remaining: this.limit - bucket.count, retryAfterSec: 0 };
  }
}
