import { describe, expect, it } from "vitest";
import { timingSafeStringEqual, verifyBearerToken } from "../src/security.js";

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
});
