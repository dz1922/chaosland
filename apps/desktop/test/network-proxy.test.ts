import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemorySecretStore } from "@chaosland/connectors";
import { afterEach, describe, expect, it } from "vitest";
import { networkProxyPath } from "../src/data-layout.js";
import {
  createProxyAwareFetch,
  friendlyProxyErrorMessage,
  isLoopbackHost,
  NetworkProxyService,
  openHttpConnectTunnel,
  PROXY_PASSWORD_SECRET_KEY,
  parseProxyUrl,
  parseScutilProxyOutput,
  resolveEnvProxyForScheme,
  validateProxySaveInput,
} from "../src/network-proxy.js";
import { findForbiddenTechnicalTerms } from "../src/portfolio-view.js";
import { findP7ForbiddenTerms } from "../src/ui-terms.js";

const cleanupCallbacks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    const fn = cleanupCallbacks.pop();
    if (fn) await fn();
  }
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "chaosland-proxy-test-"));
  cleanupCallbacks.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function listenHttp(handler: http.RequestListener): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  cleanupCallbacks.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  );
  return { server, port };
}

/** Minimal RFC 1928 + RFC 1929 SOCKS5 test server that dials real TCP targets (remapping fake domains to 127.0.0.1). */
async function startMockSocks5Server(options?: {
  readonly requiredUser?: string;
  readonly requiredPass?: string;
  readonly domainRemapHost?: string;
  readonly onTarget?: (host: string, port: number, atyp: number) => void;
}): Promise<{ port: number }> {
  const activeSockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    activeSockets.add(client);
    client.once("close", () => activeSockets.delete(client));
    let stage: "greeting" | "auth" | "request" | "tunnel" = "greeting";
    let buffer: Buffer = Buffer.alloc(0);
    let upstream: net.Socket | null = null;

    const closeBoth = () => {
      client.destroy();
      upstream?.destroy();
    };

    client.on("error", closeBoth);
    client.on("data", (chunk) => {
      if (stage === "tunnel") {
        upstream?.write(chunk);
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);

      while (true) {
        if (stage === "greeting") {
          const nMethods = buffer[1];
          if (nMethods === undefined) return;
          if (buffer.length < 2 + nMethods) return;
          const methods = buffer.subarray(2, 2 + nMethods);
          buffer = buffer.subarray(2 + nMethods);
          if (options?.requiredUser !== undefined) {
            if (!methods.includes(0x02)) {
              client.end(Buffer.from([0x05, 0xff]));
              return;
            }
            client.write(Buffer.from([0x05, 0x02]));
            stage = "auth";
          } else {
            client.write(Buffer.from([0x05, 0x00]));
            stage = "request";
          }
        } else if (stage === "auth") {
          const uLen = buffer[1];
          if (uLen === undefined) return;
          const pLen = buffer[2 + uLen];
          if (pLen === undefined) return;
          if (buffer.length < 3 + uLen + pLen) return;
          const user = buffer.subarray(2, 2 + uLen).toString("utf8");
          const pass = buffer.subarray(3 + uLen, 3 + uLen + pLen).toString("utf8");
          buffer = buffer.subarray(3 + uLen + pLen);
          if (user === options?.requiredUser && pass === (options?.requiredPass ?? "")) {
            client.write(Buffer.from([0x01, 0x00]));
            stage = "request";
          } else {
            client.end(Buffer.from([0x01, 0x01]));
            return;
          }
        } else if (stage === "request") {
          const atyp = buffer[3];
          if (atyp === undefined) return;
          let host = "";
          let offset = 4;
          if (atyp === 0x01) {
            if (buffer.length < 4 + 4 + 2) return;
            host = `${buffer[4]}.${buffer[5]}.${buffer[6]}.${buffer[7]}`;
            offset = 8;
          } else if (atyp === 0x03) {
            const len = buffer[4];
            if (len === undefined) return;
            if (buffer.length < 5 + len + 2) return;
            host = buffer.subarray(5, 5 + len).toString("utf8");
            offset = 5 + len;
          } else {
            client.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            return;
          }
          const port = buffer.readUInt16BE(offset);
          const trailing = buffer.subarray(offset + 2);
          buffer = Buffer.alloc(0);
          options?.onTarget?.(host, port, atyp);

          const dialHost = atyp === 0x03 && options?.domainRemapHost ? options.domainRemapHost : host;
          stage = "tunnel";
          upstream = net.connect({ host: dialHost, port }, () => {
            client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
            if (trailing.length > 0) upstream?.write(trailing);
          });
          upstream.on("data", (data) => client.write(data));
          upstream.on("end", () => client.end());
          upstream.on("error", closeBoth);
          client.on("end", () => upstream?.end());
          return;
        } else {
          return;
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  cleanupCallbacks.push(
    () =>
      new Promise<void>((resolve) => {
        for (const s of activeSockets) s.destroy();
        server.close(() => resolve());
      }),
  );
  return { port };
}

describe("network-proxy", () => {
  it("parses macOS scutil --proxy output cleanly", () => {
    const sample = `<dictionary> {
      ExceptionsList : <array> {
        0 : *.local
        1 : 169.254/16
      }
      HTTPEnable : 1
      HTTPPort : 7890
      HTTPProxy : 127.0.0.1
      HTTPSEnable : 1
      HTTPSPort : 7890
      HTTPSProxy : 127.0.0.1
      SOCKSEnable : 1
      SOCKSPort : 7891
      SOCKSProxy : 127.0.0.1
    }`;
    const parsed = parseScutilProxyOutput(sample);
    expect(parsed.http).toEqual({ protocol: "http", host: "127.0.0.1", port: 7890 });
    expect(parsed.https).toEqual({ protocol: "http", host: "127.0.0.1", port: 7890 });
    expect(parsed.socks).toEqual({ protocol: "socks5", host: "127.0.0.1", port: 7891 });

    const disabled = parseScutilProxyOutput(`HTTPEnable : 0\nHTTPProxy : 127.0.0.1\nHTTPPort : 7890`);
    expect(disabled.http).toBeUndefined();
    expect(disabled.https).toBeUndefined();
    expect(disabled.socks).toBeUndefined();
  });

  it("parses environment proxy URLs and prioritizes scheme-specific variables", () => {
    expect(parseProxyUrl("socks5h://alice:s%40cret@127.0.0.1:1080")).toEqual({
      protocol: "socks5",
      host: "127.0.0.1",
      port: 1080,
      username: "alice",
      password: "s@cret",
    });
    expect(
      resolveEnvProxyForScheme("https:", { HTTP_PROXY: "http://127.0.0.1:8080", HTTPS_PROXY: "http://127.0.0.1:7890" }),
    ).toEqual({
      protocol: "http",
      host: "127.0.0.1",
      port: 7890,
    });
    expect(resolveEnvProxyForScheme("https:", { ALL_PROXY: "socks5://127.0.0.1:10808" })).toEqual({
      protocol: "socks5",
      host: "127.0.0.1",
      port: 10808,
    });
  });

  it("stores proxy password only in SecretStore and never writes secrets to network-proxy.json", async () => {
    const dataDir = makeTempDir();
    const store = new InMemorySecretStore();
    const service = new NetworkProxyService({
      dataDir,
      secretStore: store,
      env: {},
      readSystemProxy: async () => ({}),
    });

    const saved = await service.saveConfig({
      mode: "socks5",
      host: "127.0.0.1",
      port: 1080,
      username: "demo-user",
      password: "top-secret-password",
    });
    expect(saved.mode).toBe("socks5");
    expect(saved.host).toBe("127.0.0.1");
    expect(saved.port).toBe(1080);
    expect(saved.username).toBe("demo-user");
    expect(saved.hasPassword).toBe(true);

    const diskRaw = readFileSync(networkProxyPath(dataDir), "utf8");
    expect(diskRaw).not.toContain("top-secret-password");
    expect(await store.get(PROXY_PASSWORD_SECRET_KEY)).toBe("top-secret-password");

    // Saving again for the same endpoint without password field keeps the stored password intact.
    const kept = await service.saveConfig({
      mode: "socks5",
      host: "127.0.0.1",
      port: 1080,
      username: "demo-user",
    });
    expect(kept.hasPassword).toBe(true);
    expect(await store.get(PROXY_PASSWORD_SECRET_KEY)).toBe("top-secret-password");

    // Clearing removes it from SecretStore.
    const cleared = await service.saveConfig({
      mode: "socks5",
      host: "127.0.0.1",
      port: 1080,
      username: "demo-user",
      clearPassword: true,
    });
    expect(cleared.hasPassword).toBe(false);
    expect(await store.get(PROXY_PASSWORD_SECRET_KEY)).toBeNull();
  });

  it("rejects malformed inputs with friendly Chinese validation errors", () => {
    expect(() => validateProxySaveInput({ mode: "http", host: "", port: 7890 })).toThrow("请输入有效的代理服务器地址");
    expect(() => validateProxySaveInput({ mode: "http", host: "127.0.0.1", port: 99999 })).toThrow(
      "端口必须是 1 到 65535 之间的整数",
    );
    expect(() => validateProxySaveInput({ mode: "socks5", host: "bad host/path", port: 1080 })).toThrow(
      "请输入有效的代理服务器地址",
    );
    expect(() => validateProxySaveInput({ mode: "direct", extra: 1 })).toThrow("代理配置包含不支持的字段");
  });

  it("always bypasses loopback hosts by default (including 127/8, 0.0.0.0, localhost., *.localhost)", async () => {
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("localhost.")).toBe(true);
    expect(isLoopbackHost("foo.localhost")).toBe(true);
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("127.0.0.2")).toBe(true);
    expect(isLoopbackHost("0.0.0.0")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("[::ffff:127.0.0.1]")).toBe(true);
    expect(isLoopbackHost("api.binance.com")).toBe(false);

    let proxyResolverCalled = false;
    let directCalled = false;
    const proxiedFetch = createProxyAwareFetch(
      () => {
        proxyResolverCalled = true;
        return { protocol: "http", host: "127.0.0.1", port: 1 };
      },
      async () => {
        directCalled = true;
        return new Response("direct-ok", { status: 200 });
      },
    );
    const res = await proxiedFetch("http://127.0.0.1:11111/health");
    expect(await res.text()).toBe("direct-ok");
    expect(directCalled).toBe(true);
    expect(proxyResolverCalled).toBe(false);
  });

  it("never sends a saved Keychain password to a different host/port/username in testConnection or saveConfig (M3)", async () => {
    const dataDir = makeTempDir();
    const store = new InMemorySecretStore();
    let seenAuthOnOtherHost: string | undefined;
    const otherProxy = await listenHttp((req, res) => {
      seenAuthOnOtherHost = req.headers["proxy-authorization"];
      res.writeHead(200).end("ok");
    });

    const service = new NetworkProxyService({
      dataDir,
      secretStore: store,
      env: {},
      readSystemProxy: async () => ({}),
      testUrl: "http://example.test/health",
    });

    await service.saveConfig({
      mode: "http",
      host: "127.0.0.1",
      port: 7890,
      username: "alice",
      password: "super-secret-password",
    });
    expect(await store.get(PROXY_PASSWORD_SECRET_KEY)).toBe("super-secret-password");

    // Draft with a different port/username must NOT inherit the saved password.
    await service.testConnection({
      mode: "http",
      host: "127.0.0.1",
      port: otherProxy.port,
      username: "alice",
    });
    const decodedAuth = seenAuthOnOtherHost?.startsWith("Basic ")
      ? Buffer.from(seenAuthOnOtherHost.slice(6), "base64").toString("utf8")
      : "";
    expect(decodedAuth).not.toContain("super-secret-password");
    expect(decodedAuth).toBe("alice:");

    // Changing host/port on saveConfig without providing a new password clears the old password.
    const updated = await service.saveConfig({
      mode: "http",
      host: "127.0.0.1",
      port: otherProxy.port,
      username: "alice",
    });
    expect(updated.hasPassword).toBe(false);
    expect(await store.get(PROXY_PASSWORD_SECRET_KEY)).toBeNull();
  });

  it("respects NO_PROXY, scutil ExceptionsList, explicit :80 ports, and IPv6 proxy hosts", async () => {
    const sysService = new NetworkProxyService({
      dataDir: makeTempDir(),
      secretStore: new InMemorySecretStore(),
      env: {},
      readSystemProxy: async () => ({
        https: { protocol: "http", host: "sys-proxy.local", port: 8888 },
        exceptions: ["*.apple.com", "direct.example"],
      }),
    });
    expect(await sysService.resolveForUrl(new URL("https://api.apple.com/v1"))).toBeNull();
    expect(await sysService.resolveForUrl(new URL("https://direct.example/v1"))).toBeNull();
    expect(await sysService.resolveForUrl(new URL("https://api.binance.com/v1"))).toEqual({
      protocol: "http",
      host: "sys-proxy.local",
      port: 8888,
    });

    const envService = new NetworkProxyService({
      dataDir: makeTempDir(),
      secretStore: new InMemorySecretStore(),
      env: {
        HTTP_PROXY: "http://proxy.example:80",
        NO_PROXY: "internal.example, .corp.local",
      },
      readSystemProxy: async () => ({}),
    });
    expect(await envService.resolveForUrl(new URL("http://internal.example/v1"))).toBeNull();
    expect(await envService.resolveForUrl(new URL("http://a.corp.local/v1"))).toBeNull();
    expect(await envService.resolveForUrl(new URL("http://public.example/v1"))).toEqual({
      protocol: "http",
      host: "proxy.example",
      port: 80,
    });

    // IPv6 proxy host passes validation cleanly.
    const ipv6 = validateProxySaveInput({ mode: "socks5", host: "::1", port: 1080 });
    expect(ipv6.host).toBe("::1");
  });

  it("does not swallow Keychain delete errors when clearing a stored password", async () => {
    const dataDir = makeTempDir();
    const failingStore = {
      async get() {
        return "secret";
      },
      async set() {},
      async delete() {
        throw new Error("keychain locked");
      },
      async listRefs() {
        return [];
      },
    };
    const service = new NetworkProxyService({
      dataDir,
      secretStore: failingStore,
      env: {},
      readSystemProxy: async () => ({}),
    });
    await service.saveConfig({ mode: "http", host: "127.0.0.1", port: 7890, username: "u", password: "secret" });
    await expect(service.saveConfig({ mode: "direct", clearPassword: true })).rejects.toThrow(
      "配置已保存，但无法从系统钥匙串删除旧密码",
    );
  });

  it("routes HTTP requests through an authenticated HTTP proxy", async () => {
    let seenAuth: string | undefined;
    let seenUrl: string | undefined;
    const proxyServer = await listenHttp((req, res) => {
      seenAuth = req.headers["proxy-authorization"];
      seenUrl = req.url;
      if (seenAuth !== `Basic ${Buffer.from("u1:p1").toString("base64")}`) {
        res.writeHead(407, { "Proxy-Authenticate": 'Basic realm="test"' });
        res.end("auth required");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("via-http-proxy");
    });

    const proxiedFetch = createProxyAwareFetch(
      () => ({ protocol: "http", host: "127.0.0.1", port: proxyServer.port, username: "u1", password: "p1" }),
      fetch,
      { bypassLoopback: false },
    );
    const res = await proxiedFetch("http://example.test/latest-mac.json");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("via-http-proxy");
    expect(seenUrl).toBe("http://example.test/latest-mac.json");
    expect(seenAuth).toBe(`Basic ${Buffer.from("u1:p1").toString("base64")}`);
  });

  it("establishes an HTTP CONNECT tunnel with Basic auth and rejects 407 cleanly", async () => {
    const echoServer = net.createServer((sock) => {
      sock.on("data", (d) => sock.write(Buffer.concat([Buffer.from("ECHO:"), d])));
    });
    await new Promise<void>((resolve) => echoServer.listen(0, "127.0.0.1", () => resolve()));
    const echoPort = (echoServer.address() as AddressInfo).port;
    cleanupCallbacks.push(() => new Promise<void>((resolve) => echoServer.close(() => resolve())));

    const expectedAuth = `Basic ${Buffer.from("bob:pw").toString("base64")}`;
    const proxyServer = await listenHttp((_req, res) => {
      res.writeHead(405).end();
    });
    proxyServer.server.on("connect", (req, clientSocket, head) => {
      if (req.headers["proxy-authorization"] !== expectedAuth) {
        clientSocket.write("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
        clientSocket.end();
        return;
      }
      const upstream = net.connect(echoPort, "127.0.0.1", () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on("error", () => clientSocket.destroy());
    });

    await expect(
      openHttpConnectTunnel(
        { protocol: "http", host: "127.0.0.1", port: proxyServer.port, username: "bob", password: "wrong" },
        "example.test",
        443,
      ),
    ).rejects.toThrow("PROXY_AUTH_FAILED");

    const tunnel = await openHttpConnectTunnel(
      { protocol: "http", host: "127.0.0.1", port: proxyServer.port, username: "bob", password: "pw" },
      "example.test",
      443,
    );
    const reply = await new Promise<string>((resolve, reject) => {
      tunnel.once("data", (chunk) => resolve(chunk.toString("utf8")));
      tunnel.once("error", reject);
      tunnel.write("ping");
    });
    tunnel.destroy();
    expect(reply).toBe("ECHO:ping");
  });

  it("routes requests through an authenticated SOCKS5 proxy using remote DNS (ATYP=0x03) and follows redirects", async () => {
    const target = await listenHttp((req, res) => {
      if (req.url === "/redirect") {
        res.writeHead(302, { Location: "/final" });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("via-socks5-final");
    });

    const seenTargets: Array<{ host: string; port: number; atyp: number }> = [];
    const socks = await startMockSocks5Server({
      requiredUser: "tguser",
      requiredPass: "tgpass",
      domainRemapHost: "127.0.0.1",
      onTarget: (host, port, atyp) => seenTargets.push({ host, port, atyp }),
    });

    const proxiedFetch = createProxyAwareFetch(
      () => ({ protocol: "socks5", host: "127.0.0.1", port: socks.port, username: "tguser", password: "tgpass" }),
      fetch,
      { bypassLoopback: false },
    );
    const res = await proxiedFetch(`http://remote-dns.test:${target.port}/redirect`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("via-socks5-final");
    expect(seenTargets.length).toBeGreaterThanOrEqual(2);
    expect(seenTargets[0]).toEqual({ host: "remote-dns.test", port: target.port, atyp: 0x03 });

    // Wrong credentials must fail with a friendly auth message.
    const badFetch = createProxyAwareFetch(
      () => ({ protocol: "socks5", host: "127.0.0.1", port: socks.port, username: "tguser", password: "wrong" }),
      fetch,
      { bypassLoopback: false },
    );
    await expect(badFetch(`http://remote-dns.test:${target.port}/final`)).rejects.toThrow("PROXY_AUTH_FAILED");
  });

  it("tests unsaved draft proxy configurations via testConnection()", async () => {
    const dataDir = makeTempDir();
    const store = new InMemorySecretStore();
    const target = await listenHttp((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"version":"0.0.4"}');
    });
    const socks = await startMockSocks5Server({ domainRemapHost: "127.0.0.1" });

    const service = new NetworkProxyService({
      dataDir,
      secretStore: store,
      env: {},
      readSystemProxy: async () => ({}),
      testUrl: `http://update-check.test:${target.port}/latest-mac.json`,
    });

    const ok = await service.testConnection({ mode: "socks5", host: "127.0.0.1", port: socks.port });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.latencyMs).toBeGreaterThan(0);
      expect(ok.message).toContain("连接成功");
    }

    // Closed port yields friendly error.
    const failed = await service.testConnection({ mode: "http", host: "127.0.0.1", port: 1 });
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.message).toMatch(/无法连接|代理|连接/);
    }
  });

  it("keeps all user-facing messages in network-proxy.ts free of forbidden technical jargon (V17)", () => {
    const samples = [
      friendlyProxyErrorMessage(new Error("PROXY_AUTH_FAILED")),
      friendlyProxyErrorMessage(new Error("PROXY_TIMEOUT")),
      friendlyProxyErrorMessage(Object.assign(new Error("refused"), { code: "ECONNREFUSED" })),
      friendlyProxyErrorMessage(new Error("PROXY_BAD_SOCKS_VERSION")),
      friendlyProxyErrorMessage(new Error("PROXY_SOCKS_REPLY_4")),
      friendlyProxyErrorMessage(new Error("unknown")),
    ].join("\n");
    expect(findP7ForbiddenTerms(samples)).toEqual([]);
    expect(findForbiddenTechnicalTerms(samples)).toEqual([]);
  });
});
