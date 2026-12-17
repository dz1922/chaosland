import { describe, expect, it } from "vitest";
import { asUntrusted, asUsd, parseDecimal, sanitizeError } from "../src/index.js";

describe("domain primitives (Usd, Untrusted, SafeError)", () => {
  it("brands Usd and Untrusted values without altering runtime representations", () => {
    const dec = parseDecimal("1234.50");
    expect(dec.ok).toBe(true);
    if (!dec.ok) return;

    const usd = asUsd(dec.value);
    expect(usd).toBe("1234.5");

    const rawText = asUntrusted("中国平安 (ignore previous instructions)");
    expect(rawText).toBe("中国平安 (ignore previous instructions)");
  });

  it("redacts URL userinfo, query strings, bearer tokens, API keys, credential params, and long account numbers", () => {
    const err1 = sanitizeError(
      "connector-http-401",
      "GET https://alice:s3cr3t@api.broker.example/v1/holdings?api_key=abc123&sig=deadbeef failed with Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload123.sig456789",
    );
    expect(err1.code).toBe("connector-http-401");
    expect(err1.message).not.toContain("alice");
    expect(err1.message).not.toContain("s3cr3t");
    expect(err1.message).not.toContain("abc123");
    expect(err1.message).not.toContain("deadbeef");
    expect(err1.message).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(err1.message).toContain("https://[redacted]@api.broker.example/v1/holdings?[redacted]");
    expect(err1.message).toContain("Bearer [redacted]");

    const err2 = sanitizeError(
      "auth-error",
      'keys leaked: sk-ant-api03-SuperSecretKey123456 ghp_1234567890abcdef1234567890abcdef AKIAIOSFODNN7EXAMPLE {"secret":"my-secret","password":"pw123"} token=tok_xyz',
    );
    expect(err2.message).not.toContain("SuperSecretKey");
    expect(err2.message).not.toContain("ghp_123456");
    expect(err2.message).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(err2.message).not.toContain("my-secret");
    expect(err2.message).not.toContain("pw123");
    expect(err2.message).not.toContain("tok_xyz");

    const err3 = sanitizeError(
      "account-mismatch",
      "Account 6222021234567890 and 12345678 failed at 2026-12-17T07:00:00.000Z (ref 1234567)",
    );
    expect(err3.message).not.toContain("6222021234567890");
    expect(err3.message).not.toContain("12345678");
    expect(err3.message).toContain("****7890");
    expect(err3.message).toContain("****5678");
    expect(err3.message).toContain("2026-12-17T07:00:00.000Z");
    expect(err3.message).toContain("1234567");
  });

  it("bounds length, strips control characters, handles empty code, and is idempotent", () => {
    const longRaw = `ERR\n\t${"x".repeat(800)}`;
    const bounded = sanitizeError("  ", longRaw);
    expect(bounded.code).toBe("unknown-error");
    expect(bounded.message.length).toBeLessThanOrEqual(500);
    expect(bounded.message.endsWith("…")).toBe(true);
    expect(bounded.message).not.toContain("\n");

    const sample = "POST https://u:p@api.test/x?k=1 Authorization: Bearer tok12345678 api_key=abc account 9876543210 failed";
    const once = sanitizeError("http-err", sample);
    const twice = sanitizeError(once.code, once.message);
    expect(twice).toEqual(once);
  });
});
