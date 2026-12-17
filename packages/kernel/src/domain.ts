import type { Brand } from "./brand.js";
import type { Decimal } from "./decimal.js";

/** USD amount; should only be constructed by valuation code. */
export type Usd = Brand<Decimal, "Usd">;

export function asUsd(d: Decimal): Usd {
  return d as Usd;
}

/** External untrusted data (OCR text, broker names, raw error strings). Never interpolate into system prompts. */
export type Untrusted<T> = Brand<T, "Untrusted">;

export function asUntrusted<T>(v: T): Untrusted<T> {
  return v as Untrusted<T>;
}

/** Error payload sanitized for persistence and logging (secrets, query params, and full account numbers redacted). */
export type SafeError = {
  readonly code: string;
  readonly message: string;
};

const MAX_CODE_LENGTH = 64;
const MAX_MESSAGE_LENGTH = 500;

const URL_USERINFO = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s@"'<>]+)@/g;
const URL_QUERY = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s?"'<>]+)\?[^\s"'<>)]*/g;
const URL_FRAGMENT = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s#"'<>]+)#[^\s"'<>)]*/g;
const AUTH_SCHEME = /\b(Bearer|Basic|Token)\s+(?!\[redacted\])[^\s,;'"`]+/gi;
const KNOWN_SECRET_TOKENS =
  /\b(?:sk[-_][A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,})\b/g;

const CREDENTIAL_KEY_NAMES =
  "api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|secret(?:[_-]?key)?|client[_-]?secret|consumer[_-]?secret|private[_-]?key|pass(?:word|wd|phrase)?|pwd|token|signature|sig|authorization|cookie|session(?:[_-]?id)?|x-api-key|x-mbx-apikey|ok-access-(?:key|passphrase|sign)";
const CREDENTIAL_QUOTED = new RegExp(`(["']?)(${CREDENTIAL_KEY_NAMES})\\1\\s*([:=])\\s*(["'])(?!\\[redacted\\])[^"']*\\4`, "gi");
const CREDENTIAL_UNQUOTED = new RegExp(
  `\\b(${CREDENTIAL_KEY_NAMES})\\s*([:=])\\s*(?!(?:(?:Bearer|Basic|Token)\\s+)?\\[redacted\\])[^\\s,;&"')\\]}]+`,
  "gi",
);
const LONG_ACCOUNT_NUMBER = /(?<!\d)\d{4,}(\d{4})(?!\d)/g;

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

export function sanitizeError(code: string, rawMessage: string): SafeError {
  const cleanedCode = stripControlChars(code).trim().replace(/\s+/g, "-").slice(0, MAX_CODE_LENGTH) || "unknown-error";

  let message = stripControlChars(rawMessage).replace(/\s+/g, " ").trim();
  message = message.replace(URL_USERINFO, "$1[redacted]@");
  message = message.replace(URL_QUERY, "$1?[redacted]");
  message = message.replace(URL_FRAGMENT, "$1#[redacted]");
  message = message.replace(AUTH_SCHEME, "$1 [redacted]");
  message = message.replace(KNOWN_SECRET_TOKENS, "[redacted]");
  message = message.replace(CREDENTIAL_QUOTED, "$1$2$1$3$4[redacted]$4");
  message = message.replace(CREDENTIAL_UNQUOTED, "$1$2[redacted]");
  message = message.replace(LONG_ACCOUNT_NUMBER, "****$1");

  if (message.length > MAX_MESSAGE_LENGTH) {
    message = `${message.slice(0, MAX_MESSAGE_LENGTH - 1)}…`;
  }

  return { code: cleanedCode, message };
}
