import { describe, expect, it } from "vitest";
import { FixedWindowRateLimiter, timingSafeStringEqual, verifyBearerToken } from "../src/security.js";

describe("Security utilities", () => {
  it("performs constant-time string comparison accurately", () => {
    expect(timingSafeStringEqual("abc-123", "abc-123")).toBe(true);
    expect(timingSafeStringEqual("abc-123", "abc-124")).toBe(false);
    expect(timingSafeStringEqual("short", "much-longer-string")).toBe(false);
  });

  it("validates Bearer tokens strictly", () => {
    expect(verifyBearerToken("Bearer secret-123", "secret-123")).toBe(true);
    expect(verifyBearerToken("bearer secret-123", "secret-123")).toBe(true);
    expect(verifyBearerToken("Bearer wrong", "secret-123")).toBe(false);
    expect(verifyBearerToken("Basic secret-123", "secret-123")).toBe(false);
    expect(verifyBearerToken(undefined, "secret-123")).toBe(false);
    expect(verifyBearerToken("Bearer secret-123", null)).toBe(false);
  });

  it("limits requests per key within a fixed window and resets afterwards", () => {
    let now = 1_000_000;
    const limiter = new FixedWindowRateLimiter({ limit: 2, windowMs: 60_000, now: () => now });
    expect(limiter.hit("a").allowed).toBe(true);
    expect(limiter.hit("a").remaining).toBe(0);
    const denied = limiter.hit("a");
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterSec).toBe(60);
    expect(limiter.hit("b").allowed).toBe(true);

    now += 30_500;
    expect(limiter.hit("a").retryAfterSec).toBe(30);
    now += 30_000;
    expect(limiter.hit("a").allowed).toBe(true);
  });

  it("keeps the key table bounded under many distinct clients", () => {
    let now = 0;
    const limiter = new FixedWindowRateLimiter({ limit: 5, windowMs: 1000, maxKeys: 16, now: () => now });
    for (let i = 0; i < 10_000; i++) {
      limiter.hit(`ip-${i}`);
      expect(limiter.size).toBeLessThanOrEqual(16);
    }
    now += 5000;
    limiter.hit("fresh");
    // 跨窗口后惰性清理掉全部过期 key
    expect(limiter.size).toBe(1);
  });
});
