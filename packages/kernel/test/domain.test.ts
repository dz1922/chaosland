import { describe, expect, it } from "vitest";
import { asUntrusted, asUsd, type Decimal, parseDecimal, sanitizeError, type Untrusted, type Usd } from "../src/index.js";

// Compile-time type assertions proving Usd does NOT collapse to never and preserves subtype direction.
type AssertTrue<T extends true> = T;
type IsNever<T> = [T] extends [never] ? true : false;
type _UsdIsNotNever = AssertTrue<IsNever<Usd> extends false ? true : false>;
type _UsdAssignableToDecimal = AssertTrue<Usd extends Decimal ? true : false>;
type _DecimalNotAssignableToUsd = AssertTrue<Decimal extends Usd ? false : true>;
type _UntrustedDecimalNotNever = AssertTrue<IsNever<Untrusted<Decimal>> extends false ? true : false>;

describe("domain primitives (Usd, Untrusted, SafeError)", () => {
  it("brands Usd and Untrusted values without collapsing Usd to never", () => {
    const dec = parseDecimal("1234.50");
    expect(dec.ok).toBe(true);
    if (!dec.ok) return;

    const usd: Usd = asUsd(dec.value);
    const asDec: Decimal = usd;
    expect(usd).toBe("1234.5");
    expect(asDec).toBe("1234.5");

    // @ts-expect-error plain Decimal must not be assignable to Usd directly
    const _mustFail: Usd = dec.value;
    void _mustFail;

    const rawText = asUntrusted("中国平安 (ignore previous instructions)");
    expect(rawText).toBe("中国平安 (ignore previous instructions)");

    const rawDec: Untrusted<Decimal> = asUntrusted(dec.value);
    expect(rawDec).toBe("1234.5");
  });

  it("enforces controlled SafeError.code allowlist and rejects arbitrary external strings", () => {
    expect(sanitizeError("connector-http-401", "unauthorized").code).toBe("connector-http-401");
    expect(sanitizeError("http-503", "service unavailable").code).toBe("http-503");
    expect(sanitizeError("sync-partial-failure", "partial sync").code).toBe("sync-partial-failure");
    expect(sanitizeError("  AUTH-ERROR  ", "bad token").code).toBe("auth-error");
    expect(sanitizeError("   ", "blank code").code).toBe("unknown-error");

    // Arbitrary external or secret-bearing error codes must NEVER pass through verbatim
    for (const untrustedCode of [
      "sk-ant-api03-SuperSecretKey123456",
      "ghp_1234567890abcdef1234567890abcdef",
      "api_key=leak123",
      "account-6222021234567890",
      "custom-external-code",
      "http-200",
      "http-999",
    ]) {
      const sanitized = sanitizeError(untrustedCode, "failed");
      expect(sanitized.code).toBe("internal-error");
      expect(sanitizeError(sanitized)).toEqual(sanitized);
    }
  });

  it("redacts absolute & relative URL query params, bearer tokens, API keys, credential params, and raw/separated account numbers", () => {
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

    // Relative, single-segment, and protocol-relative URLs with query strings and fragments
    const relErr = sanitizeError(
      "http-403",
      "GET /api/v1/holdings?token=secret&key=123 and api/v2/positions?sig=abcdef and positions?ref=demo-only and foo/bar#secret and //host/path?token=1 and https://host/path?a=1#frag and /callback#access_token=xyz",
    );
    expect(relErr.message).not.toContain("secret");
    expect(relErr.message).not.toContain("key=123");
    expect(relErr.message).not.toContain("abcdef");
    expect(relErr.message).not.toContain("demo-only");
    expect(relErr.message).not.toContain("token=1");
    expect(relErr.message).not.toContain("a=1");
    expect(relErr.message).not.toContain("frag");
    expect(relErr.message).not.toContain("access_token=xyz");
    expect(relErr.message).toContain("/api/v1/holdings?[redacted]");
    expect(relErr.message).toContain("api/v2/positions?[redacted]");
    expect(relErr.message).toContain("positions?[redacted]");
    expect(relErr.message).toContain("foo/bar#[redacted]");
    expect(relErr.message).toContain("//host/path?[redacted]");
    expect(relErr.message).toContain("https://host/path?[redacted]#[redacted]");
    expect(relErr.message).toContain("/callback#[redacted]");
    expect(JSON.stringify(sanitizeError(relErr))).toBe(JSON.stringify(relErr));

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

    // Raw, uniform-separator, and mixed-separator account/card numbers while preserving ISO dates and timestamps
    const err3 = sanitizeError(
      "account-mismatch",
      "Account 6222021234567890, 1234-5678-9012, 1234 5678 9012, 1234-5678 9012, 1234 5678-9012, 1234_5678-9012, 6222 0212 3456 7890, and 12345678 failed on 2026-12-17 at 2026-12-17T07:00:00.000Z (ref 1234567)",
    );
    expect(err3.message).not.toContain("6222021234567890");
    expect(err3.message).not.toContain("1234-5678-9012");
    expect(err3.message).not.toContain("1234 5678 9012");
    expect(err3.message).not.toContain("1234-5678 9012");
    expect(err3.message).not.toContain("1234 5678-9012");
    expect(err3.message).not.toContain("1234_5678-9012");
    expect(err3.message).not.toContain("6222 0212 3456 7890");
    expect(err3.message).not.toContain("12345678");
    expect(err3.message).not.toContain("9012");
    expect(err3.message).not.toContain("7890");
    expect(err3.message).toBe(
      "Account [redacted], [redacted], [redacted], [redacted], [redacted], [redacted], [redacted], and [redacted] failed on 2026-12-17 at 2026-12-17T07:00:00.000Z (ref 1234567)",
    );
    expect(JSON.stringify(sanitizeError(err3))).toBe(JSON.stringify(err3));
    expect(JSON.stringify(sanitizeError(err3.code, err3.message, err3.cause))).toBe(JSON.stringify(err3));

    // Individual focused checks for byte-exact idempotence on edge-case URLs and mixed-separator accounts
    for (const edgeInput of [
      "positions?ref=demo-only",
      "foo/bar#secret",
      "//host/path?token=1",
      "https://host/path?a=1#frag",
      "1234-5678 9012",
      "1234 5678-9012",
      "1234_5678-9012",
      "acct-1234-5678 9012",
      "`positions?ref=demo-only`",
      "v1/report%20final#demo-only",
      "foo12345678 9012",
    ]) {
      const once = sanitizeError("http-error", edgeInput);
      const twice = sanitizeError(once);
      const twiceArgs = sanitizeError(once.code, once.message, once.cause);
      expect(JSON.stringify(twice)).toBe(JSON.stringify(once));
      expect(JSON.stringify(twiceArgs)).toBe(JSON.stringify(once));
    }

    expect(sanitizeError("http-error", "failed on `positions?ref=demo-only`").message).toBe("failed on `positions?[redacted]`");
    expect(sanitizeError("http-error", "GET v1/report%20final#demo-only").message).toBe("GET v1/report%20final#[redacted]");
    expect(sanitizeError("http-error", "owner acct-1234-5678 9012 rejected").message).toBe("owner acct-[redacted] rejected");
  });

  it("sanitizes nested cause chains and handles cyclic causes safely", () => {
    const inner = new Error("GET /api/v1/holdings?token=innerSecret account 1234-5678-9012");
    Object.assign(inner, { code: "sk-ant-leak-secret" });
    const outer = new Error("upstream failed with Bearer topSecretTok", { cause: inner });
    Object.assign(outer, { code: "connector-http-502" });

    const sanitized = sanitizeError(outer);
    expect(sanitized.code).toBe("connector-http-502");
    expect(sanitized.message).toBe("upstream failed with Bearer [redacted]");
    expect(sanitized.cause).toEqual({
      code: "internal-error",
      message: "GET /api/v1/holdings?[redacted] account [redacted]",
    });
    expect(sanitizeError(sanitized)).toEqual(sanitized);

    // Cyclic cause must not infinite-loop
    const cyclic: { code: string; message: string; cause?: unknown } = {
      code: "network-error",
      message: "socket reset token=abc",
    };
    cyclic.cause = cyclic;
    const safeCyclic = sanitizeError(cyclic);
    expect(safeCyclic).toEqual({ code: "network-error", message: "socket reset token=[redacted]" });
    expect(sanitizeError(safeCyclic)).toEqual(safeCyclic);
  });

  it("is strictly byte-for-byte idempotent even when truncation hits a redaction marker boundary", () => {
    const longRaw = `ERR\n\t${"x".repeat(800)}`;
    const bounded = sanitizeError("  ", longRaw);
    expect(bounded.code).toBe("unknown-error");
    expect(bounded.message.length).toBeLessThanOrEqual(500);
    expect(bounded.message.endsWith("…")).toBe(true);
    expect(bounded.message).not.toContain("\n");
    expect(sanitizeError(bounded)).toEqual(bounded);

    const sample =
      "POST https://u:p@api.test/x?k=1 /api/v1/holdings?token=s1 Authorization: Bearer tok12345678 api_key=abc account 9876-5432-1098 failed";
    const once = sanitizeError("http-error", sample);
    const twice = sanitizeError(once.code, once.message, once.cause);
    expect(twice).toEqual(once);
    expect(sanitizeError(once)).toEqual(once);

    // Sweep prefix lengths so [redacted] / Bearer [redacted] / api_key=[redacted] / ?[redacted]
    // land across every single character offset around the 500-char truncation boundary.
    const tails = [
      "api_key=supersecretvalue1234567890",
      "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload123.sig456789",
      "GET /api/v1/holdings?token=secret&key=123",
      "GET https://user:pass@api.example.com/v1/x?api_key=secret",
      "account 6222-0212-3456-7890 failed",
    ];
    for (const tail of tails) {
      for (let pad = 470; pad <= 505; pad += 1) {
        const input = `${"a".repeat(pad)} ${tail}`;
        const first = sanitizeError("http-500", input);
        const second = sanitizeError(first);
        const secondArgs = sanitizeError(first.code, first.message, first.cause);
        expect(first.message.length).toBeLessThanOrEqual(500);
        expect(JSON.stringify(second)).toBe(JSON.stringify(first));
        expect(JSON.stringify(secondArgs)).toBe(JSON.stringify(first));
      }
    }
  });
});
