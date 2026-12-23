import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { Readable } from "node:stream";
import tls from "node:tls";
import { InMemorySecretStore, MacKeychainSecretStore, type SecretStore } from "@chaosland/connectors";
import { networkProxyPath, readStructuredFileInside, writeStructuredFileInside } from "./data-layout.js";

export type ProxyMode = "system" | "http" | "socks5" | "direct";

export type NetworkProxyConfig = {
  readonly version: 1;
  readonly mode: ProxyMode;
  readonly host: string;
  readonly port: number | null;
  readonly username: string;
  readonly hasPassword: boolean;
};

export type DetectedProxyEndpoint = {
  readonly protocol: "http" | "socks5";
  readonly host: string;
  readonly port: number;
};

export type NetworkProxyState = NetworkProxyConfig & {
  readonly detectedSystemProxy: DetectedProxyEndpoint | null;
};

export type NetworkProxySaveInput = {
  readonly mode: ProxyMode;
  readonly host?: string;
  readonly port?: number | null;
  readonly username?: string;
  /** Omit to keep an already-saved password; pass `""` or `clearPassword: true` to clear it. */
  readonly password?: string;
  readonly clearPassword?: boolean;
};

export type ProxyTestResult =
  { readonly ok: true; readonly latencyMs: number; readonly message: string } | { readonly ok: false; readonly message: string };

export type ResolvedProxyTarget = {
  readonly protocol: "http" | "socks5";
  readonly host: string;
  readonly port: number;
  readonly username?: string;
  readonly password?: string;
};

export type SystemProxySnapshot = {
  readonly http?: DetectedProxyEndpoint | undefined;
  readonly https?: DetectedProxyEndpoint | undefined;
  readonly socks?: DetectedProxyEndpoint | undefined;
};

export const PROXY_PASSWORD_SECRET_KEY = "proxy.password";
export const PROXY_KEYCHAIN_SERVICE = "com.chaosland.app.proxy";

const PROXY_MODES = new Set<ProxyMode>(["system", "http", "socks5", "direct"]);
const MAX_HOST_LENGTH = 253;
const MAX_CREDENTIAL_LENGTH = 256;
const MAX_REDIRECTS = 10;
const CONNECT_TIMEOUT_MS = 12_000;
const TEST_TIMEOUT_MS = 10_000;
const SCUTIL_TIMEOUT_MS = 2_000;
const SYSTEM_PROXY_CACHE_MS = 3_000;

export const DEFAULT_PROXY_TEST_URL = "https://github.com/dz1922/chaosland/releases/latest/download/latest-mac.json";

export const DEFAULT_NETWORK_PROXY_CONFIG: NetworkProxyConfig = {
  version: 1,
  mode: "system",
  host: "",
  port: null,
  username: "",
  hasPassword: false,
};

export class ProxyConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProxyConfigError";
  }
}

export function createProxySecretStore(env: Readonly<Record<string, string | undefined>> = process.env): SecretStore {
  if (env.CHAOSLAND_SMOKE_TEST === "1" && env.CHAOSLAND_TEST_SECRET_STORE === "memory") {
    return new InMemorySecretStore();
  }
  return new MacKeychainSecretStore({ service: PROXY_KEYCHAIN_SERVICE });
}

/** Strips bracket notation from IPv6 literals and checks whether a host is local loopback. */
export function isLoopbackHost(rawHost: string): boolean {
  const host = rawHost
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "0:0:0:0:0:0:0:1";
}

function isSafeHost(host: string): boolean {
  if (!host || host.length > MAX_HOST_LENGTH) return false;
  if (/[\s\r\n/\\:@?#"']/.test(host)) return false;
  // Bracketed IPv6 literal, plain IPv6 literal, IPv4 literal, or DNS hostname.
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (net.isIP(bare) !== 0) return true;
  return /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/.test(host);
}

function normalizeHost(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]") && net.isIP(trimmed.slice(1, -1)) === 6) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parsePort(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > 65535) return NaN;
  return n;
}

function isStoredNetworkProxyConfig(value: unknown): value is NetworkProxyConfig {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  const allowed = new Set(["version", "mode", "host", "port", "username", "hasPassword"]);
  if (keys.some((k) => !allowed.has(k))) return false;
  if (record.version !== 1) return false;
  if (typeof record.mode !== "string" || !PROXY_MODES.has(record.mode as ProxyMode)) return false;
  if (typeof record.host !== "string" || record.host.length > MAX_HOST_LENGTH) return false;
  if (
    record.port !== null &&
    (typeof record.port !== "number" || !Number.isInteger(record.port) || record.port < 1 || record.port > 65535)
  ) {
    return false;
  }
  if (typeof record.username !== "string" || record.username.length > MAX_CREDENTIAL_LENGTH) return false;
  if (typeof record.hasPassword !== "boolean") return false;
  return true;
}

export function validateProxySaveInput(raw: unknown): NetworkProxySaveInput {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ProxyConfigError("代理配置格式不正确");
  }
  const record = raw as Record<string, unknown>;
  const allowed = new Set(["mode", "host", "port", "username", "password", "clearPassword"]);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) throw new ProxyConfigError("代理配置包含不支持的字段");
  }
  const mode = record.mode;
  if (typeof mode !== "string" || !PROXY_MODES.has(mode as ProxyMode)) {
    throw new ProxyConfigError("请选择有效的代理模式");
  }
  const typedMode = mode as ProxyMode;
  const rawHost = record.host === undefined ? "" : record.host;
  if (typeof rawHost !== "string") throw new ProxyConfigError("代理服务器地址格式不正确");
  const host = normalizeHost(rawHost);

  const port = parsePort(record.port);
  if (Number.isNaN(port)) throw new ProxyConfigError("端口必须是 1 到 65535 之间的整数");

  const rawUsername = record.username === undefined ? "" : record.username;
  if (typeof rawUsername !== "string" || rawUsername.length > MAX_CREDENTIAL_LENGTH || /[\r\n]/.test(rawUsername)) {
    throw new ProxyConfigError("代理账号格式不正确");
  }
  const username = rawUsername.trim();

  let password: string | undefined;
  if (record.password !== undefined) {
    if (typeof record.password !== "string" || record.password.length > MAX_CREDENTIAL_LENGTH || /[\r\n]/.test(record.password)) {
      throw new ProxyConfigError("代理密码格式不正确");
    }
    password = record.password;
  }
  if (record.clearPassword !== undefined && typeof record.clearPassword !== "boolean") {
    throw new ProxyConfigError("代理配置格式不正确");
  }
  const clearPassword = record.clearPassword === true;

  if (typedMode === "http" || typedMode === "socks5") {
    if (!host || !isSafeHost(host)) throw new ProxyConfigError("请输入有效的代理服务器地址");
    if (port === null) throw new ProxyConfigError("请输入 1 到 65535 之间的代理端口");
  } else if (host && !isSafeHost(host)) {
    throw new ProxyConfigError("代理服务器地址格式不正确");
  }

  return {
    mode: typedMode,
    host,
    port,
    username,
    ...(password !== undefined ? { password } : {}),
    ...(clearPassword ? { clearPassword: true } : {}),
  };
}

/** Parses `scutil --proxy` output from macOS into HTTP / HTTPS / SOCKS5 proxy endpoints. */
export function parseScutilProxyOutput(output: string): SystemProxySnapshot {
  const values = new Map<string, string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z0-9_]+)\s*:\s*(.+?)\s*$/.exec(rawLine);
    if (match?.[1] && match[2] !== undefined) {
      values.set(match[1], match[2]);
    }
  }
  const readEndpoint = (
    enableKey: string,
    hostKey: string,
    portKey: string,
    protocol: "http" | "socks5",
  ): DetectedProxyEndpoint | undefined => {
    if (values.get(enableKey) !== "1") return undefined;
    const rawHost = values.get(hostKey) ?? "";
    const host = normalizeHost(rawHost);
    const port = parsePort(values.get(portKey));
    if (!host || !isSafeHost(host) || port === null || Number.isNaN(port)) return undefined;
    return { protocol, host, port };
  };
  return {
    http: readEndpoint("HTTPEnable", "HTTPProxy", "HTTPPort", "http"),
    https: readEndpoint("HTTPSEnable", "HTTPSProxy", "HTTPSPort", "http"),
    socks: readEndpoint("SOCKSEnable", "SOCKSProxy", "SOCKSPort", "socks5"),
  };
}

/** Parses an environment proxy URL such as `http://127.0.0.1:7890` or `socks5://user:pass@127.0.0.1:1080`. */
export function parseProxyUrl(rawUrl: string): ResolvedProxyTarget | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  const proto = parsed.protocol.toLowerCase();
  const protocol: "http" | "socks5" | null =
    proto === "http:" || proto === "https:"
      ? "http"
      : proto === "socks5:" || proto === "socks5h:" || proto === "socks:"
        ? "socks5"
        : null;
  if (!protocol) return null;
  const host = normalizeHost(parsed.hostname);
  if (!host || !isSafeHost(host)) return null;
  const port = parsed.port ? parsePort(parsed.port) : protocol === "socks5" ? 1080 : 8080;
  if (port === null || Number.isNaN(port)) return null;
  const username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
  const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;
  return {
    protocol,
    host,
    port,
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
  };
}

export function resolveEnvProxyForScheme(
  scheme: "http:" | "https:",
  env: Readonly<Record<string, string | undefined>> = process.env,
): ResolvedProxyTarget | null {
  const keys =
    scheme === "https:"
      ? ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "HTTP_PROXY", "http_proxy"]
      : ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "HTTPS_PROXY", "https_proxy"];
  for (const key of keys) {
    const val = env[key];
    if (!val) continue;
    const parsed = parseProxyUrl(val);
    if (parsed) return parsed;
  }
  return null;
}

export function pickSystemProxyForScheme(snapshot: SystemProxySnapshot, scheme: "http:" | "https:"): ResolvedProxyTarget | null {
  const picked =
    scheme === "https:"
      ? (snapshot.https ?? snapshot.socks ?? snapshot.http)
      : (snapshot.http ?? snapshot.socks ?? snapshot.https);
  return picked ? { protocol: picked.protocol, host: picked.host, port: picked.port } : null;
}

function readMacScutilProxy(): Promise<SystemProxySnapshot> {
  if (process.platform !== "darwin") return Promise.resolve({});
  return new Promise((resolve) => {
    execFile("/usr/sbin/scutil", ["--proxy"], { timeout: SCUTIL_TIMEOUT_MS, maxBuffer: 64 * 1024 }, (err, stdout) => {
      if (err || !stdout) {
        resolve({});
        return;
      }
      resolve(parseScutilProxyOutput(stdout));
    });
  });
}

function abortError(): Error {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

/** Reads an exact number of bytes from a socket in non-flowing (`readable`) mode without over-reading. */
function readExactBytes(
  socket: net.Socket,
  byteCount: number,
  options: { readonly timeoutMs: number; readonly signal?: AbortSignal | undefined },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(abortError());
      return;
    }
    const chunks: Buffer[] = [];
    let collected = 0;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener("readable", onReadable);
      socket.removeListener("error", onError);
      socket.removeListener("end", onEnd);
      socket.removeListener("close", onClose);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const first = chunks[0];
      resolve(chunks.length === 1 && first ? first : Buffer.concat(chunks, collected));
    };

    const tryRead = () => {
      while (collected < byteCount) {
        const piece = socket.read(byteCount - collected) as Buffer | null;
        if (piece === null) break;
        chunks.push(piece);
        collected += piece.length;
      }
      if (collected >= byteCount) finish();
    };

    const timer = setTimeout(() => fail(new Error("PROXY_TIMEOUT")), options.timeoutMs);
    const onAbort = () => fail(abortError());
    const onError = (err: Error) => fail(err);
    const onEnd = () => fail(new Error("PROXY_CLOSED"));
    const onClose = () => fail(new Error("PROXY_CLOSED"));
    const onReadable = () => tryRead();

    options.signal?.addEventListener("abort", onAbort, { once: true });
    socket.on("readable", onReadable);
    socket.on("error", onError);
    socket.on("end", onEnd);
    socket.on("close", onClose);
    tryRead();
  });
}

/** Reads HTTP response headers up to `\r\n\r\n` in non-flowing mode, unshifting any trailing bytes cleanly. */
function readHttpHeaderBlock(
  socket: net.Socket,
  options: { readonly maxBytes: number; readonly timeoutMs: number; readonly signal?: AbortSignal | undefined },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(abortError());
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener("readable", onReadable);
      socket.removeListener("error", onError);
      socket.removeListener("end", onEnd);
      socket.removeListener("close", onClose);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const tryRead = () => {
      while (true) {
        const piece = socket.read() as Buffer | null;
        if (piece === null) return;
        chunks.push(piece);
        total += piece.length;
        if (total > options.maxBytes) {
          fail(new Error("PROXY_RESPONSE_TOO_LARGE"));
          return;
        }
        const first = chunks[0];
        const combined = chunks.length === 1 && first ? first : Buffer.concat(chunks, total);
        const endIdx = combined.indexOf("\r\n\r\n");
        if (endIdx !== -1) {
          const consumed = endIdx + 4;
          const remainder = combined.subarray(consumed);
          settled = true;
          cleanup();
          if (remainder.length > 0) socket.unshift(remainder);
          resolve(combined.subarray(0, consumed));
          return;
        }
      }
    };

    const timer = setTimeout(() => fail(new Error("PROXY_TIMEOUT")), options.timeoutMs);
    const onAbort = () => fail(abortError());
    const onError = (err: Error) => fail(err);
    const onEnd = () => fail(new Error("PROXY_CLOSED"));
    const onClose = () => fail(new Error("PROXY_CLOSED"));
    const onReadable = () => tryRead();

    options.signal?.addEventListener("abort", onAbort, { once: true });
    socket.on("readable", onReadable);
    socket.on("error", onError);
    socket.on("end", onEnd);
    socket.on("close", onClose);
    tryRead();
  });
}

function openTcpSocket(host: string, port: number, timeoutMs: number, signal?: AbortSignal): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const socket = net.connect({ host, port });
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener("connect", onConnect);
      socket.removeListener("error", onError);
      signal?.removeEventListener("abort", onAbort);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(err);
    };
    const onConnect = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(socket);
    };
    const onError = (err: Error) => fail(err);
    const onAbort = () => fail(abortError());
    const timer = setTimeout(() => fail(new Error("PROXY_CONNECT_TIMEOUT")), timeoutMs);

    signal?.addEventListener("abort", onAbort, { once: true });
    socket.once("connect", onConnect);
    socket.once("error", onError);
  });
}

function proxyBasicAuthHeader(username?: string, password?: string): string | undefined {
  if (!username && !password) return undefined;
  return `Basic ${Buffer.from(`${username ?? ""}:${password ?? ""}`, "utf8").toString("base64")}`;
}

function formatHostForAuthority(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

/** Opens an HTTP CONNECT tunnel through an HTTP proxy to `targetHost:targetPort`. */
export async function openHttpConnectTunnel(
  proxy: ResolvedProxyTarget,
  targetHost: string,
  targetPort: number,
  signal?: AbortSignal,
): Promise<net.Socket> {
  const socket = await openTcpSocket(proxy.host, proxy.port, CONNECT_TIMEOUT_MS, signal);
  try {
    const authority = `${formatHostForAuthority(targetHost)}:${targetPort}`;
    const auth = proxyBasicAuthHeader(proxy.username, proxy.password);
    const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`, "Proxy-Connection: Keep-Alive"];
    if (auth) lines.push(`Proxy-Authorization: ${auth}`);
    lines.push("", "");
    socket.write(lines.join("\r\n"));

    const headerBuf = await readHttpHeaderBlock(socket, {
      maxBytes: 16 * 1024,
      timeoutMs: CONNECT_TIMEOUT_MS,
      signal,
    });

    const statusLine = headerBuf.toString("latin1").split("\r\n", 1)[0] ?? "";
    const statusMatch = /^HTTP\/\d\.\d\s+(\d{3})/.exec(statusLine);
    const statusCode = statusMatch?.[1] ? Number(statusMatch[1]) : 0;
    if (statusCode === 407) throw new Error("PROXY_AUTH_FAILED");
    if (statusCode !== 200) throw new Error(`PROXY_CONNECT_STATUS_${statusCode}`);

    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

function encodeSocks5Address(host: string): Buffer {
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (net.isIPv4(bare)) {
    const parts = bare.split(".").map((n) => Number(n));
    return Buffer.from([0x01, parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts[3] ?? 0]);
  }
  const hostBuf = Buffer.from(bare, "utf8");
  if (hostBuf.length === 0 || hostBuf.length > 255) throw new Error("PROXY_BAD_HOST");
  return Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf]);
}

/** Opens a SOCKS5 TCP tunnel (RFC 1928 + RFC 1929) using remote DNS (`ATYP=0x03`) for hostnames. */
export async function openSocks5Tunnel(
  proxy: ResolvedProxyTarget,
  targetHost: string,
  targetPort: number,
  signal?: AbortSignal,
): Promise<net.Socket> {
  const socket = await openTcpSocket(proxy.host, proxy.port, CONNECT_TIMEOUT_MS, signal);
  try {
    const hasAuth = Boolean(proxy.username || proxy.password);
    const greeting = hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
    socket.write(greeting);

    const methodRes = await readExactBytes(socket, 2, { timeoutMs: CONNECT_TIMEOUT_MS, signal });
    if (methodRes[0] !== 0x05) throw new Error("PROXY_BAD_SOCKS_VERSION");
    const chosenMethod = methodRes[1];
    if (chosenMethod === 0xff) throw new Error("PROXY_AUTH_FAILED");

    if (chosenMethod === 0x02) {
      if (!hasAuth) throw new Error("PROXY_AUTH_FAILED");
      const userBuf = Buffer.from(proxy.username ?? "", "utf8");
      const passBuf = Buffer.from(proxy.password ?? "", "utf8");
      if (userBuf.length > 255 || passBuf.length > 255) throw new Error("PROXY_AUTH_FAILED");
      socket.write(Buffer.concat([Buffer.from([0x01, userBuf.length]), userBuf, Buffer.from([passBuf.length]), passBuf]));

      const authRes = await readExactBytes(socket, 2, { timeoutMs: CONNECT_TIMEOUT_MS, signal });
      if (authRes[1] !== 0x00) throw new Error("PROXY_AUTH_FAILED");
    } else if (chosenMethod !== 0x00) {
      throw new Error("PROXY_AUTH_FAILED");
    }

    const addrBuf = encodeSocks5Address(targetHost);
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort, 0);
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrBuf, portBuf]));

    const replyHead = await readExactBytes(socket, 4, { timeoutMs: CONNECT_TIMEOUT_MS, signal });
    if (replyHead[0] !== 0x05) throw new Error("PROXY_BAD_SOCKS_REPLY");
    if (replyHead[1] !== 0x00) throw new Error(`PROXY_SOCKS_REPLY_${replyHead[1]}`);

    const atyp = replyHead[3];
    if (atyp === 0x01) {
      await readExactBytes(socket, 4 + 2, { timeoutMs: CONNECT_TIMEOUT_MS, signal });
    } else if (atyp === 0x04) {
      await readExactBytes(socket, 16 + 2, { timeoutMs: CONNECT_TIMEOUT_MS, signal });
    } else if (atyp === 0x03) {
      const lenBuf = await readExactBytes(socket, 1, { timeoutMs: CONNECT_TIMEOUT_MS, signal });
      await readExactBytes(socket, (lenBuf[0] ?? 0) + 2, { timeoutMs: CONNECT_TIMEOUT_MS, signal });
    } else {
      throw new Error("PROXY_BAD_SOCKS_REPLY");
    }
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

function upgradeSocketToTls(socket: net.Socket, servername: string, signal?: AbortSignal): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      socket.destroy();
      reject(abortError());
      return;
    }
    const bare = servername.startsWith("[") && servername.endsWith("]") ? servername.slice(1, -1) : servername;
    const tlsSocket = tls.connect({
      socket,
      ...(net.isIP(bare) === 0 ? { servername: bare } : {}),
      rejectUnauthorized: true,
    });
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      tlsSocket.removeListener("secureConnect", onSecure);
      tlsSocket.removeListener("error", onError);
      signal?.removeEventListener("abort", onAbort);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      tlsSocket.destroy();
      reject(err);
    };
    const onSecure = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(tlsSocket);
    };
    const onError = (err: Error) => fail(err);
    const onAbort = () => fail(abortError());
    const timer = setTimeout(() => fail(new Error("PROXY_TLS_TIMEOUT")), CONNECT_TIMEOUT_MS);

    signal?.addEventListener("abort", onAbort, { once: true });
    tlsSocket.once("secureConnect", onSecure);
    tlsSocket.once("error", onError);
  });
}

async function readBodyBuffer(body: NonNullable<RequestInit["body"]> | null | undefined): Promise<Buffer | undefined> {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), "utf8");
  // Fallback for Blob / ReadableStream / FormData via standard Response conversion.
  const ab = await new Response(body).arrayBuffer();
  return Buffer.from(ab);
}

function headersToRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

function incomingHeadersToWebHeaders(raw: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

function executeSingleProxiedRequest(
  targetUrl: URL,
  proxy: ResolvedProxyTarget,
  options: {
    readonly method: string;
    readonly headers: Headers;
    readonly body: Buffer | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<Response> {
  return (async () => {
    const isHttps = targetUrl.protocol === "https:";
    const targetHost = targetUrl.hostname;
    const targetPort = targetUrl.port ? Number(targetUrl.port) : isHttps ? 443 : 80;
    const reqHeaders = headersToRecord(options.headers);
    if (!reqHeaders.host && !reqHeaders.Host) {
      reqHeaders.Host = targetUrl.host;
    }
    if (options.body !== undefined && !reqHeaders["content-length"] && !reqHeaders["Content-Length"]) {
      reqHeaders["Content-Length"] = String(options.body.byteLength);
    }
    // Single-use tunnel connections keep teardown predictable and prevent leaking sockets across proxy changes.
    reqHeaders.Connection = "close";

    let tunnelSocket: net.Socket | tls.TLSSocket | null = null;
    let requestOptions: http.RequestOptions;

    if (proxy.protocol === "http" && !isHttps) {
      const auth = proxyBasicAuthHeader(proxy.username, proxy.password);
      if (auth) reqHeaders["Proxy-Authorization"] = auth;
      requestOptions = {
        host: proxy.host,
        port: proxy.port,
        method: options.method,
        path: targetUrl.toString(),
        headers: reqHeaders,
        agent: false,
      };
    } else {
      const rawSocket =
        proxy.protocol === "socks5"
          ? await openSocks5Tunnel(proxy, targetHost, targetPort, options.signal)
          : await openHttpConnectTunnel(proxy, targetHost, targetPort, options.signal);
      const established = isHttps ? await upgradeSocketToTls(rawSocket, targetHost, options.signal) : rawSocket;
      tunnelSocket = established;
      requestOptions = {
        host: targetHost,
        port: targetPort,
        method: options.method,
        path: `${targetUrl.pathname || "/"}${targetUrl.search}`,
        headers: reqHeaders,
        createConnection: () => established,
      };
    }

    return await new Promise<Response>((resolve, reject) => {
      if (options.signal?.aborted) {
        tunnelSocket?.destroy();
        reject(abortError());
        return;
      }
      const req = http.request(requestOptions);
      let settled = false;

      const onAbort = () => {
        req.destroy(abortError());
        tunnelSocket?.destroy();
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });

      const finishReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        options.signal?.removeEventListener("abort", onAbort);
        tunnelSocket?.destroy();
        reject(err);
      };

      req.on("error", finishReject);
      req.on("response", (res) => {
        if (settled) return;
        settled = true;
        const status = res.statusCode ?? 502;
        const webHeaders = incomingHeadersToWebHeaders(res.headers);
        const nullBody = options.method === "HEAD" || status === 204 || status === 205 || status === 304;
        if (nullBody) {
          res.resume();
          options.signal?.removeEventListener("abort", onAbort);
          resolve(new Response(null, { status, statusText: res.statusMessage ?? "", headers: webHeaders }));
          return;
        }
        const onStreamAbort = () => res.destroy(abortError());
        options.signal?.addEventListener("abort", onStreamAbort, { once: true });
        res.once("end", () => options.signal?.removeEventListener("abort", onStreamAbort));
        res.once("close", () => options.signal?.removeEventListener("abort", onStreamAbort));
        res.once("error", () => options.signal?.removeEventListener("abort", onStreamAbort));
        options.signal?.removeEventListener("abort", onAbort);

        const bodyStream = Readable.toWeb(res) as ReadableStream<Uint8Array>;
        resolve(new Response(bodyStream, { status, statusText: res.statusMessage ?? "", headers: webHeaders }));
      });

      if (options.body !== undefined) req.end(options.body);
      else req.end();
    });
  })();
}

/**
 * Creates a standard `fetch`-compatible function that resolves proxy settings dynamically per request.
 * Loopback addresses (`localhost`, `127.0.0.1`, `::1`) always bypass the proxy unless disabled for unit tests.
 */
export function createProxyAwareFetch(
  resolveProxy: (url: URL) => Promise<ResolvedProxyTarget | null> | ResolvedProxyTarget | null,
  directFetch: typeof fetch = fetch,
  options?: { readonly bypassLoopback?: boolean },
): typeof fetch {
  const bypassLoopback = options?.bypassLoopback !== false;
  return async function proxyAwareFetch(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
    const request = input instanceof Request ? input : null;
    const rawUrl = request ? request.url : input instanceof URL ? input.toString() : String(input);
    const initialUrl = new URL(rawUrl);

    if (
      (initialUrl.protocol !== "http:" && initialUrl.protocol !== "https:") ||
      (bypassLoopback && isLoopbackHost(initialUrl.hostname))
    ) {
      return directFetch(input, init);
    }

    const firstProxy = await resolveProxy(initialUrl);
    if (!firstProxy) {
      return directFetch(input, init);
    }

    const redirectMode: NonNullable<RequestInit["redirect"]> = init?.redirect ?? request?.redirect ?? "follow";
    const signal = init?.signal ?? request?.signal ?? undefined;
    let method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    const headers = new Headers(request?.headers);
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headers.set(key, value);
      });
    }
    let body =
      init?.body !== undefined
        ? await readBodyBuffer(init.body)
        : request && method !== "GET" && method !== "HEAD"
          ? Buffer.from(await request.clone().arrayBuffer())
          : undefined;

    const buildDirectInit = (): RequestInit => ({
      method,
      headers,
      redirect: redirectMode,
      ...(body ? { body: new Uint8Array(body) } : {}),
      ...(signal ? { signal } : {}),
    });

    let currentUrl = initialUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (bypassLoopback && isLoopbackHost(currentUrl.hostname)) {
        return directFetch(currentUrl.toString(), buildDirectInit());
      }
      const proxy = hop === 0 ? firstProxy : await resolveProxy(currentUrl);
      if (!proxy) {
        return directFetch(currentUrl.toString(), buildDirectInit());
      }

      const response = await executeSingleProxiedRequest(currentUrl, proxy, { method, headers, body, signal });
      const isRedirect =
        response.status === 301 ||
        response.status === 302 ||
        response.status === 303 ||
        response.status === 307 ||
        response.status === 308;
      if (!isRedirect) return response;
      if (redirectMode === "manual") return response;
      if (redirectMode === "error") {
        await response.body?.cancel().catch(() => {});
        throw new TypeError("Unexpected redirect response");
      }
      const location = response.headers.get("location");
      if (!location) return response;
      await response.body?.cancel().catch(() => {});
      if (hop === MAX_REDIRECTS) throw new TypeError("Too many redirects");

      const nextUrl = new URL(location, currentUrl);
      if (nextUrl.origin !== currentUrl.origin) {
        headers.delete("authorization");
        headers.delete("cookie");
      }
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
        method = "GET";
        body = undefined;
        headers.delete("content-length");
        headers.delete("content-type");
      }
      currentUrl = nextUrl;
    }

    throw new TypeError("Too many redirects");
  };
}

/** Converts proxy/network errors into short, user-friendly Chinese messages without technical jargon. */
export function friendlyProxyErrorMessage(error: unknown): string {
  if (error instanceof ProxyConfigError) return error.message;
  const code =
    typeof error === "object" && error !== null && "code" in error && typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : "";
  const msg = error instanceof Error ? error.message : "";
  if (msg === "PROXY_AUTH_FAILED") return "代理认证失败，请检查账号和密码";
  if (
    msg === "PROXY_TIMEOUT" ||
    msg === "PROXY_CONNECT_TIMEOUT" ||
    msg === "PROXY_TLS_TIMEOUT" ||
    msg === "Aborted" ||
    code === "ETIMEDOUT"
  ) {
    return "连接超时，请检查代理是否已开启或节点是否可用";
  }
  if (code === "ECONNREFUSED") return "无法连接到代理服务器，请确认代理软件已运行且端口正确";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "找不到代理服务器地址，请检查拼写";
  if (code === "EHOSTUNREACH" || code === "ENETUNREACH") return "网络不可达，请检查代理或本机网络";
  if (msg.startsWith("PROXY_SOCKS_REPLY_") || msg.startsWith("PROXY_CONNECT_STATUS_")) {
    return "代理服务器拒绝了连接，请检查代理类型（HTTP / SOCKS5）或节点状态";
  }
  if (msg.startsWith("PROXY_BAD_SOCKS")) {
    return "代理协议不匹配，请确认端口对应的是 HTTP 还是 SOCKS5";
  }
  if (code.startsWith("ERR_TLS") || code === "DEPTH_ZERO_SELF_SIGNED_CERT" || code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE") {
    return "安全证书校验未通过，请检查代理配置";
  }
  return "连接测试失败，请检查代理设置或网络状态";
}

export type NetworkProxyServiceOptions = {
  readonly dataDir: string;
  readonly secretStore: SecretStore;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly readSystemProxy?: () => Promise<SystemProxySnapshot>;
  readonly directFetch?: typeof fetch;
  readonly testUrl?: string;
};

export class NetworkProxyService {
  readonly #dataDir: string;
  readonly #configPath: string;
  readonly #secretStore: SecretStore;
  readonly #env: Readonly<Record<string, string | undefined>>;
  readonly #readSystemProxy: () => Promise<SystemProxySnapshot>;
  readonly #directFetch: typeof fetch;
  readonly #testUrl: string;

  #cachedConfig: NetworkProxyConfig | null = null;
  #cachedMtimeMs = -1;
  #cachedSystemProxy: { readonly snapshot: SystemProxySnapshot; readonly at: number } | null = null;

  constructor(options: NetworkProxyServiceOptions) {
    this.#dataDir = options.dataDir;
    this.#configPath = networkProxyPath(options.dataDir);
    this.#secretStore = options.secretStore;
    this.#env = options.env ?? process.env;
    this.#readSystemProxy = options.readSystemProxy ?? readMacScutilProxy;
    this.#directFetch = options.directFetch ?? fetch;
    this.#testUrl = options.testUrl ?? DEFAULT_PROXY_TEST_URL;
  }

  readConfig(): NetworkProxyConfig {
    let mtimeMs = -1;
    try {
      mtimeMs = statSync(this.#configPath).mtimeMs;
    } catch {
      this.#cachedConfig = DEFAULT_NETWORK_PROXY_CONFIG;
      this.#cachedMtimeMs = -1;
      return DEFAULT_NETWORK_PROXY_CONFIG;
    }
    if (this.#cachedConfig && this.#cachedMtimeMs === mtimeMs) {
      return this.#cachedConfig;
    }
    const stored = readStructuredFileInside(
      this.#dataDir,
      this.#configPath,
      DEFAULT_NETWORK_PROXY_CONFIG,
      isStoredNetworkProxyConfig,
    );
    this.#cachedConfig = stored;
    this.#cachedMtimeMs = mtimeMs;
    return stored;
  }

  async #getSystemProxySnapshot(force = false): Promise<SystemProxySnapshot> {
    const now = Date.now();
    if (!force && this.#cachedSystemProxy && now - this.#cachedSystemProxy.at < SYSTEM_PROXY_CACHE_MS) {
      return this.#cachedSystemProxy.snapshot;
    }
    const snapshot = await this.#readSystemProxy();
    this.#cachedSystemProxy = { snapshot, at: now };
    return snapshot;
  }

  async getState(refreshSystem = false): Promise<NetworkProxyState> {
    const config = this.readConfig();
    const envProxy = resolveEnvProxyForScheme("https:", this.#env);
    let detected: DetectedProxyEndpoint | null = envProxy
      ? { protocol: envProxy.protocol, host: envProxy.host, port: envProxy.port }
      : null;
    if (!detected) {
      const snapshot = await this.#getSystemProxySnapshot(refreshSystem);
      const picked = pickSystemProxyForScheme(snapshot, "https:");
      if (picked) detected = { protocol: picked.protocol, host: picked.host, port: picked.port };
    }
    return { ...config, detectedSystemProxy: detected };
  }

  async saveConfig(rawInput: unknown): Promise<NetworkProxyState> {
    const input = validateProxySaveInput(rawInput);
    const prev = this.readConfig();

    let hasPassword = prev.hasPassword;
    if (input.clearPassword || input.password === "") {
      if (prev.hasPassword || input.clearPassword) {
        await this.#secretStore.delete(PROXY_PASSWORD_SECRET_KEY).catch(() => {});
      }
      hasPassword = false;
    } else if (input.password !== undefined) {
      await this.#secretStore.set(PROXY_PASSWORD_SECRET_KEY, input.password);
      hasPassword = true;
    }

    const next: NetworkProxyConfig = {
      version: 1,
      mode: input.mode,
      host: input.host ?? "",
      port: input.port ?? null,
      username: input.username ?? "",
      hasPassword,
    };

    writeStructuredFileInside(this.#dataDir, this.#configPath, next);
    this.#cachedConfig = next;
    try {
      this.#cachedMtimeMs = statSync(this.#configPath).mtimeMs;
    } catch {
      this.#cachedMtimeMs = -1;
    }
    return this.getState(true);
  }

  async resolveForUrl(url: URL, override?: NetworkProxySaveInput): Promise<ResolvedProxyTarget | null> {
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (isLoopbackHost(url.hostname)) return null;
    const scheme = url.protocol as "http:" | "https:";

    if (override) {
      if (override.mode === "direct") return null;
      if (override.mode === "system") {
        const envProxy = resolveEnvProxyForScheme(scheme, this.#env);
        if (envProxy) return envProxy;
        const snapshot = await this.#getSystemProxySnapshot(true);
        return pickSystemProxyForScheme(snapshot, scheme);
      }
      const host = override.host ?? "";
      const port = override.port ?? null;
      if (!host || port === null) return null;
      const username = override.username || undefined;
      let password: string | undefined;
      if (override.clearPassword || override.password === "") {
        password = undefined;
      } else if (override.password !== undefined) {
        password = override.password;
      } else if (this.readConfig().hasPassword) {
        password = (await this.#secretStore.get(PROXY_PASSWORD_SECRET_KEY).catch(() => null)) ?? undefined;
      }
      return {
        protocol: override.mode,
        host,
        port,
        ...(username ? { username } : {}),
        ...(password ? { password } : {}),
      };
    }

    const config = this.readConfig();
    if (config.mode === "direct") return null;
    if (config.mode === "system") {
      const envProxy = resolveEnvProxyForScheme(scheme, this.#env);
      if (envProxy) return envProxy;
      const snapshot = await this.#getSystemProxySnapshot(false);
      return pickSystemProxyForScheme(snapshot, scheme);
    }
    if (!config.host || config.port === null) return null;
    const username = config.username || undefined;
    const password = config.hasPassword
      ? ((await this.#secretStore.get(PROXY_PASSWORD_SECRET_KEY).catch(() => null)) ?? undefined)
      : undefined;
    return {
      protocol: config.mode,
      host: config.host,
      port: config.port,
      ...(username ? { username } : {}),
      ...(password ? { password } : {}),
    };
  }

  createFetch(): typeof fetch {
    return createProxyAwareFetch((url) => this.resolveForUrl(url), this.#directFetch);
  }

  /** Tests either the supplied unsaved draft config or the currently saved proxy config against the update server. */
  async testConnection(rawDraft?: unknown): Promise<ProxyTestResult> {
    let draft: NetworkProxySaveInput | undefined;
    if (rawDraft !== undefined) {
      try {
        draft = validateProxySaveInput(rawDraft);
      } catch (error) {
        return { ok: false, message: friendlyProxyErrorMessage(error) };
      }
    }

    const probeFetch = createProxyAwareFetch((url) => this.resolveForUrl(url, draft), this.#directFetch);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TEST_TIMEOUT_MS);
    const started = Date.now();
    try {
      const res = await probeFetch(this.#testUrl, {
        method: "GET",
        redirect: "follow",
        signal: controller.signal,
        headers: { "User-Agent": "chaosland-proxy-check" },
      });
      await res.body?.cancel().catch(() => {});
      const latencyMs = Math.max(1, Date.now() - started);
      if (res.status >= 200 && res.status < 500) {
        return { ok: true, latencyMs, message: `连接成功 · 延迟 ${latencyMs} ms` };
      }
      return { ok: false, message: `远程服务暂时不可用（状态 ${res.status}）` };
    } catch (error) {
      return { ok: false, message: friendlyProxyErrorMessage(error) };
    } finally {
      clearTimeout(timer);
    }
  }
}
