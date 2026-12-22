import type { Decimal } from "./decimal.js";

declare const usdBrand: unique symbol;
declare const untrustedBrand: unique symbol;

/** USD amount; should only be constructed by valuation code. */
export type Usd = Decimal & { readonly [usdBrand]: true };

export function asUsd(d: Decimal): Usd {
  return d as Usd;
}

/** External untrusted data (OCR text, broker names, raw error strings). Never interpolate into system prompts. */
export type Untrusted<T> = T & { readonly [untrustedBrand]: true };

export function asUntrusted<T>(v: T): Untrusted<T> {
  return v as Untrusted<T>;
}

export const SAFE_ERROR_CODES = [
  "unknown-error",
  "internal-error",
  "invalid-input",
  "validation-error",
  "timeout",
  "network-error",
  "rate-limited",
  "auth-error",
  "auth-expired",
  "permission-denied",
  "not-found",
  "conflict",
  "parse-error",
  "unsupported",
  "account-mismatch",
  "connector-error",
  "connector-timeout",
  "connector-rate-limited",
  "connector-auth-failed",
  "http-error",
  "storage-error",
  "migration-error",
  "price-fetch-failed",
  "capture-failed",
  "sync-partial-failure",
] as const;

export type SafeErrorCode = (typeof SAFE_ERROR_CODES)[number] | `${"connector-" | ""}http-${4 | 5}${number}`;

const SAFE_ERROR_CODE_SET: ReadonlySet<string> = new Set(SAFE_ERROR_CODES);
const HTTP_STATUS_ERROR_CODE = /^(?:connector-)?http-[45]\d{2}$/;

export function isSafeErrorCode(code: string): code is SafeErrorCode {
  return SAFE_ERROR_CODE_SET.has(code) || HTTP_STATUS_ERROR_CODE.test(code);
}

/** Error payload sanitized for persistence and logging (secrets, query params, and full account numbers redacted). */
export type SafeError = {
  readonly code: string;
  readonly message: string;
  readonly cause?: SafeError;
};

const MAX_MESSAGE_LENGTH = 500;
const MAX_CAUSE_DEPTH = 4;
const REDACTED_MARKER = "[redacted]";

const URL_USERINFO = /(^|[\s"'`([{=:])((?:[a-zA-Z][a-zA-Z0-9+.-]*:)?\/\/)(?!\[redacted\]@)([^/\s@"'`<>]+)@/g;
const URL_QUERY =
  /(^|[\s"'`([{=:])((?:[a-zA-Z][a-zA-Z0-9+.-]*:)?\/\/[^\s?#"'`<>]+)\?(?!\[redacted\](?=$|[\s#"'`<>)]))[^\s#"'`<>)]+/g;
const URL_FRAGMENT =
  /(^|[\s"'`([{=:])((?:[a-zA-Z][a-zA-Z0-9+.-]*:)?\/\/[^\s#"'`<>]+)#(?!\[redacted\](?=$|[\s"'`<>)]))[^\s"'`<>)]+/g;
const RELATIVE_ROOT_URL_QUERY = /(^|[\s"'`([{=:])(\/(?!\/)[^\s?#"'`<>]*)\?(?!\[redacted\](?=$|[\s#"'`<>)]))[^\s#"'`<>)]+/g;
const RELATIVE_PATH_URL_QUERY =
  /(^|[\s"'`([{=:])([A-Za-z0-9._%-]+(?:\/[A-Za-z0-9._%~:@!$&'()*+,;=-]*)*)\?(?!\[redacted\](?=$|[\s#"'`<>)]))[^\s#"'`<>)]+/g;
const RELATIVE_ROOT_URL_FRAGMENT = /(^|[\s"'`([{=:])(\/(?!\/)[^\s#"'`<>]*)#(?!\[redacted\](?=$|[\s"'`<>)]))[^\s"'`<>)]+/g;
const RELATIVE_PATH_URL_FRAGMENT =
  /(^|[\s"'`([{=:])([A-Za-z0-9._%-]+(?:\/[A-Za-z0-9._%~:@!$&'()*+,;=-]*)*(?:\?\[redacted\])?)#(?!\[redacted\](?=$|[\s"'`<>)]))[^\s"'`<>)]+/g;
const AUTH_SCHEME = /\b(Bearer|Basic|Token)\s+(?!\[redacted\](?=$|[\s,;'"`]))[^\s,;'"`]+/gi;
const KNOWN_SECRET_TOKENS =
  /\b(?:sk[-_][A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,})\b/g;

const CREDENTIAL_KEY_NAMES =
  "api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|secret(?:[_-]?key)?|client[_-]?secret|consumer[_-]?secret|private[_-]?key|pass(?:word|wd|phrase)?|pwd|token|signature|sig|authorization|cookie|session(?:[_-]?id)?|x-api-key|x-mbx-apikey|ok-access-(?:key|passphrase|sign)";
const CREDENTIAL_QUOTED = new RegExp(
  `(["']?)(${CREDENTIAL_KEY_NAMES})\\1\\s*([:=])\\s*(["'])(?!\\[redacted\\]\\4)[^"']*\\4`,
  "gi",
);
const CREDENTIAL_UNQUOTED = new RegExp(
  `\\b(${CREDENTIAL_KEY_NAMES})\\s*([:=])\\s*(?!(?:(?:Bearer|Basic|Token)\\s+)?\\[redacted\\](?=$|[\\s,;&"')\\]}]))[^\\s,;&"')\\]}]+`,
  "gi",
);
const ISO_DATE_ONLY = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;
const SEPARATED_ACCOUNT_NUMBER = /(?<![\dA-Za-z])\d+(?:[ _-]\d+)+(?![\dA-Za-z])/g;
const LONG_ACCOUNT_NUMBER = /(?<!\d)\d{8,}(?!\d)/g;

function stripControlChars(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code === 9 || code === 10 || code === 13) {
      out += " ";
    } else if (code >= 32 && code !== 127) {
      out += input[i];
    }
  }
  return out;
}

function sanitizeCode(rawCode: unknown): SafeErrorCode {
  if (typeof rawCode !== "string") return "unknown-error";
  const normalized = stripControlChars(rawCode).trim().toLowerCase();
  if (normalized.length === 0) return "unknown-error";
  return isSafeErrorCode(normalized) ? normalized : "internal-error";
}

function redactMessageBody(input: string): string {
  let message = stripControlChars(input).replace(/\s+/g, " ").trim();
  message = message.replace(URL_USERINFO, "$1$2[redacted]@");
  message = message.replace(URL_QUERY, "$1$2?[redacted]");
  message = message.replace(RELATIVE_ROOT_URL_QUERY, "$1$2?[redacted]");
  message = message.replace(RELATIVE_PATH_URL_QUERY, "$1$2?[redacted]");
  message = message.replace(URL_FRAGMENT, "$1$2#[redacted]");
  message = message.replace(RELATIVE_ROOT_URL_FRAGMENT, "$1$2#[redacted]");
  message = message.replace(RELATIVE_PATH_URL_FRAGMENT, "$1$2#[redacted]");
  message = message.replace(AUTH_SCHEME, "$1 [redacted]");
  message = message.replace(KNOWN_SECRET_TOKENS, "[redacted]");
  message = message.replace(CREDENTIAL_QUOTED, "$1$2$1$3$4[redacted]$4");
  message = message.replace(CREDENTIAL_UNQUOTED, "$1$2[redacted]");
  message = message.replace(SEPARATED_ACCOUNT_NUMBER, (match) => {
    if (ISO_DATE_ONLY.test(match)) return match;
    const digits = match.replace(/[^0-9]/g, "");
    if (digits.length < 8) return match;
    return REDACTED_MARKER;
  });
  message = message.replace(LONG_ACCOUNT_NUMBER, REDACTED_MARKER);
  return message;
}

function adjustCutForBoundaries(message: string, initialCut: number): number {
  let cut = initialCut;
  if (cut > 0) {
    const prevCode = message.charCodeAt(cut - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      cut -= 1;
    }
  }

  // Pull back before a [redacted] placeholder if truncation would slice through it.
  const searchFrom = Math.max(0, cut - REDACTED_MARKER.length);
  const markerStart = message.indexOf(REDACTED_MARKER, searchFrom);
  if (markerStart !== -1 && markerStart < cut && markerStart + REDACTED_MARKER.length > cut) {
    cut = markerStart;
  }

  return cut;
}

function truncateIdempotently(message: string): string {
  if (message.length <= MAX_MESSAGE_LENGTH) return message;

  let cut = adjustCutForBoundaries(message, MAX_MESSAGE_LENGTH - 1);
  while (cut > 0) {
    const candidate = `${message.slice(0, cut).trimEnd()}…`;
    if (candidate.length <= MAX_MESSAGE_LENGTH && redactMessageBody(candidate) === candidate) {
      return candidate;
    }
    const prevSpace = message.lastIndexOf(" ", cut - 1);
    cut = adjustCutForBoundaries(message, prevSpace > 0 ? prevSpace : cut - 1);
  }
  return "…";
}

function sanitizeMessage(rawMessage: unknown): string {
  if (typeof rawMessage !== "string") return "";
  return truncateIdempotently(redactMessageBody(rawMessage));
}

function sanitizeCauseValue(value: unknown, depth: number, seen: WeakSet<object>): SafeError | undefined {
  if (value === undefined || value === null || depth >= MAX_CAUSE_DEPTH) {
    return undefined;
  }
  if (typeof value === "object") {
    if (seen.has(value)) return undefined;
    seen.add(value);
  }
  return sanitizeUnknown(value, depth + 1, seen);
}

function sanitizeUnknown(input: unknown, depth: number, seen: WeakSet<object>): SafeError {
  if (input instanceof Error) {
    const rawCode = "code" in input ? (input as { code?: unknown }).code : undefined;
    const rawCause = "cause" in input ? (input as { cause?: unknown }).cause : undefined;
    const code = sanitizeCode(rawCode);
    const message = sanitizeMessage(input.message);
    const cause = sanitizeCauseValue(rawCause, depth, seen);
    return cause ? { code, message, cause } : { code, message };
  }

  if (typeof input === "object" && input !== null) {
    const record = input as { code?: unknown; message?: unknown; cause?: unknown };
    const code = sanitizeCode(record.code);
    const message = sanitizeMessage(record.message);
    const cause = sanitizeCauseValue(record.cause, depth, seen);
    return cause ? { code, message, cause } : { code, message };
  }

  if (typeof input === "string") {
    return { code: "unknown-error", message: sanitizeMessage(input) };
  }

  return { code: "unknown-error", message: "" };
}

export function sanitizeError(error: unknown): SafeError;
export function sanitizeError(code: string, rawMessage: string, cause?: unknown): SafeError;
export function sanitizeError(...args: [unknown] | [string, string, unknown?]): SafeError {
  const seen = new WeakSet<object>();
  if (args.length === 1) {
    const [error] = args;
    if (typeof error === "object" && error !== null) {
      seen.add(error);
    }
    return sanitizeUnknown(error, 0, seen);
  }

  const [codeArg, rawMessage, cause] = args;
  const code = sanitizeCode(codeArg);
  const message = sanitizeMessage(rawMessage ?? "");
  const sanitizedCause = sanitizeCauseValue(cause, 0, seen);
  return sanitizedCause ? { code, message, cause: sanitizedCause } : { code, message };
}
