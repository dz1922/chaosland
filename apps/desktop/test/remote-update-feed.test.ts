import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createGitHubReleaseFeed } from "../src/github-release-feed.js";
import { UPDATE_ARCH, UPDATE_BUNDLE_ID, UPDATE_TEXT, UpdateRefusedError, UpdateService } from "../src/update-service.js";

const tempDirs: string[] = [];
const servers: Server[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "chaosland-remote-update-"));
  tempDirs.push(dir);
  return dir;
}

async function startServer(
  handler: (reqUrl: string) => { status: number; headers?: Record<string, string>; body?: Buffer | string },
): Promise<string> {
  const server = createServer((req, res) => {
    const reply = handler(req.url ?? "/");
    res.writeHead(reply.status, reply.headers);
    res.end(reply.body);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return `http://127.0.0.1:${addr.port}`;
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("public GitHub Releases remote update feed", () => {
  it("fetches latest-mac.json across allowlisted redirects and downloads verified archive bytes", async () => {
    const payload = Buffer.from("PK\x03\x04fake-zip-bytes-for-sha256-test");
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const manifest = {
      version: "0.0.3",
      arch: UPDATE_ARCH,
      bundleId: UPDATE_BUNDLE_ID,
      archive: "chaosland-0.0.3-arm64-deadbeef.zip",
      sha256,
      size: payload.byteLength,
      signing: "ad-hoc",
    };

    const origin = await startServer((url) => {
      if (url === "/dz1922/chaosland/releases/latest/download/latest-mac.json") {
        return {
          status: 302,
          headers: { location: "/dz1922/chaosland/releases/download/v0.0.3/latest-mac.json" },
        };
      }
      if (url === "/dz1922/chaosland/releases/download/v0.0.3/latest-mac.json") {
        return { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify(manifest) };
      }
      if (url === "/dz1922/chaosland/releases/download/v0.0.3/chaosland-0.0.3-arm64-deadbeef.zip") {
        return { status: 200, headers: { "content-type": "application/zip" }, body: payload };
      }
      return { status: 404, body: "not found" };
    });

    const feed = createGitHubReleaseFeed({ baseOrigin: origin, allowHttpForTests: true });
    const fetched = await feed.fetchManifest();
    expect(fetched?.version).toBe("0.0.3");
    expect(fetched?.sha256).toBe(sha256);

    const dir = makeTempDir();
    const dest = join(dir, "package.zip");
    if (!fetched) throw new Error("expected manifest");
    await feed.downloadArchive(fetched, dest);
    expect(readFileSync(dest)).toEqual(payload);
  });

  it("refuses redirects to non-allowlisted hosts and rejects tampered SHA-256 archives", async () => {
    const evilRedirectOrigin = await startServer(() => ({
      status: 302,
      headers: { location: "https://evil.example.com/latest-mac.json" },
    }));
    const evilFeed = createGitHubReleaseFeed({ baseOrigin: evilRedirectOrigin, allowHttpForTests: true });
    await expect(evilFeed.fetchManifest()).rejects.toMatchObject({ code: "network" });

    const realPayload = Buffer.from("good-bytes");
    const tamperedPayload = Buffer.from("evil-bytes");
    const goodSha = createHash("sha256").update(realPayload).digest("hex");
    const tamperedOrigin = await startServer((url) => {
      if (url.endsWith("latest-mac.json")) {
        return {
          status: 200,
          body: JSON.stringify({
            version: "0.0.4",
            arch: UPDATE_ARCH,
            bundleId: UPDATE_BUNDLE_ID,
            archive: "chaosland-0.0.4-arm64-11223344.zip",
            sha256: goodSha,
            size: realPayload.byteLength,
          }),
        };
      }
      return { status: 200, body: tamperedPayload };
    });

    const tamperedFeed = createGitHubReleaseFeed({ baseOrigin: tamperedOrigin, allowHttpForTests: true });
    const manifest = await tamperedFeed.fetchManifest();
    if (!manifest) throw new Error("expected manifest");
    const dir = makeTempDir();
    const dest = join(dir, "package.zip");
    await expect(tamperedFeed.downloadArchive(manifest, dest)).rejects.toMatchObject({ code: "bad-package" });
    expect(existsSync(dest)).toBe(false);
  });

  it("checkWithRemote detects newer GitHub release and surfaces friendly network error when offline", async () => {
    const dir = makeTempDir();
    const appDir = join(dir, "Applications", "chaosland.app", "Contents", "MacOS");
    mkdirSync(appDir, { recursive: true });
    const updateDir = join(dir, "releases");
    mkdirSync(updateDir, { recursive: true });

    let mode: "newer" | "same" | "offline" = "newer";
    const service = new UpdateService({
      currentVersion: "0.0.2",
      platform: "darwin",
      isPackaged: true,
      execPath: join(appDir, "chaosland"),
      dataDir: dir,
      updateDir,
      remoteFeed: {
        fetchManifest: async () => {
          if (mode === "offline") throw new UpdateRefusedError("network");
          return {
            version: mode === "newer" ? "0.0.3" : "0.0.2",
            publishedAt: null,
            arch: UPDATE_ARCH,
            bundleId: UPDATE_BUNDLE_ID,
            archive: "chaosland-0.0.3-arm64-abcdef12.zip",
            sha256: "a".repeat(64),
            size: 1234,
            signing: "ad-hoc",
            notes: null,
          };
        },
        downloadArchive: async () => {},
      },
      pid: process.pid,
      run: async () => ({ code: 0, stdout: "", stderr: "" }),
      launchHelper: () => undefined,
      quit: () => {},
      canWrite: () => true,
    });

    const found = await service.checkWithRemote();
    expect(found).toMatchObject({
      status: "available",
      availableVersion: "0.0.3",
      label: UPDATE_TEXT.available("0.0.3"),
      canInstall: true,
    });

    mode = "same";
    expect(await service.checkWithRemote()).toMatchObject({
      status: "latest",
      availableVersion: null,
      label: UPDATE_TEXT.latest,
    });

    mode = "offline";
    expect(await service.checkWithRemote()).toMatchObject({
      status: "error",
      availableVersion: null,
      label: UPDATE_TEXT.checkNetworkFailed,
    });
  });
});
