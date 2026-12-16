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
