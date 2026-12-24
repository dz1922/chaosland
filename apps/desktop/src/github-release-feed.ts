import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, openSync, unlinkSync, writeSync } from "node:fs";
import {
  type DownloadProgressCallback,
  isSafeArchiveName,
  MAX_ARCHIVE_BYTES,
  parseSemver,
  parseUpdateManifest,
  type RemoteUpdateFeed,
  UPDATE_MANIFEST_NAME,
  type UpdateManifest,
  UpdateRefusedError,
} from "./update-service.js";

export const DEFAULT_GITHUB_RELEASE_REPO = "dz1922/chaosland";
const DEFAULT_RELEASE_ALLOWED_HOSTS: readonly string[] = [
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com",
];
const MAX_RELEASE_REDIRECTS = 5;
const MAX_MANIFEST_BYTES = 16 * 1024;
const DEFAULT_MANIFEST_TIMEOUT_MS = 15_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

export type GitHubReleaseFeedOptions = {
  readonly repo?: string;
  /** Override base origin (e.g. `https://github.com`); tests may point to a local server. */
  readonly baseOrigin?: string;
  readonly allowedHosts?: readonly string[];
  readonly allowHttpForTests?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly manifestTimeoutMs?: number;
  readonly downloadTimeoutMs?: number;
};

function assertAllowedReleaseUrl(rawUrl: string, allowedHosts: ReadonlySet<string>, allowHttp: boolean): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new UpdateRefusedError("network");
  }
  const okProto = parsed.protocol === "https:" || (allowHttp && parsed.protocol === "http:");
  if (!okProto || parsed.username || parsed.password || !allowedHosts.has(parsed.hostname.toLowerCase())) {
    throw new UpdateRefusedError("network");
  }
  return parsed;
}

async function fetchReleaseWithRedirects(
  startUrl: string,
  opts: {
    readonly fetchImpl: typeof fetch;
    readonly allowedHosts: ReadonlySet<string>;
    readonly allowHttp: boolean;
    readonly signal: AbortSignal;
  },
): Promise<Response> {
  let currentUrl = startUrl;
  try {
    for (let hop = 0; hop <= MAX_RELEASE_REDIRECTS; hop += 1) {
      const safe = assertAllowedReleaseUrl(currentUrl, opts.allowedHosts, opts.allowHttp);
      const response = await opts.fetchImpl(safe.toString(), {
        method: "GET",
        redirect: "manual",
        signal: opts.signal,
        headers: { "User-Agent": "chaosland-updater" },
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await response.body?.cancel().catch(() => {});
        if (!location || hop === MAX_RELEASE_REDIRECTS) throw new UpdateRefusedError("network");
        currentUrl = new URL(location, safe).toString();
        continue;
      }
      return response;
    }
    throw new UpdateRefusedError("network");
  } catch (error) {
    if (error instanceof UpdateRefusedError) throw error;
    throw new UpdateRefusedError("network");
  }
}

/**
 * Fetches `latest-mac.json` and the exact tagged `.zip` asset from public GitHub Releases.
 * Every redirect host is allowlisted and every downloaded byte is checked against `manifest.size` and `manifest.sha256`.
 */
export function createGitHubReleaseFeed(options: GitHubReleaseFeedOptions = {}): RemoteUpdateFeed {
  const repo = options.repo ?? DEFAULT_GITHUB_RELEASE_REPO;
  const baseOrigin = (options.baseOrigin ?? "https://github.com").replace(/\/+$/, "");
  const allowHttp = options.allowHttpForTests === true;
  const fetchImpl = options.fetchImpl ?? fetch;
  const manifestTimeoutMs = options.manifestTimeoutMs ?? DEFAULT_MANIFEST_TIMEOUT_MS;
  const downloadTimeoutMs = options.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
  const allowedHosts = new Set((options.allowedHosts ?? DEFAULT_RELEASE_ALLOWED_HOSTS).map((h) => h.toLowerCase()));
  try {
    allowedHosts.add(new URL(baseOrigin).hostname.toLowerCase());
  } catch {
    // Validated on every request.
  }

  return {
    async fetchManifest(): Promise<UpdateManifest | null> {
      const url = `${baseOrigin}/${repo}/releases/latest/download/${UPDATE_MANIFEST_NAME}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), manifestTimeoutMs);
      try {
        const res = await fetchReleaseWithRedirects(url, {
          fetchImpl,
          allowedHosts,
          allowHttp,
          signal: controller.signal,
        });
        if (res.status === 404) {
          await res.body?.cancel().catch(() => {});
          return null;
        }
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          throw new UpdateRefusedError("network");
        }
        const chunks: Buffer[] = [];
        let total = 0;
        const reader = res.body?.getReader();
        if (!reader) throw new UpdateRefusedError("bad-package");
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > MAX_MANIFEST_BYTES) throw new UpdateRefusedError("bad-package");
            chunks.push(Buffer.from(value));
          }
        } catch (error) {
          await reader.cancel().catch(() => {});
          if (error instanceof UpdateRefusedError) throw error;
          throw new UpdateRefusedError("network");
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          throw new UpdateRefusedError("bad-package");
        }
        return parseUpdateManifest(parsed);
      } finally {
        clearTimeout(timer);
      }
    },

    async downloadArchive(manifest: UpdateManifest, destPath: string, onProgress?: DownloadProgressCallback): Promise<void> {
      if (!isSafeArchiveName(manifest.archive) || !parseSemver(manifest.version)) {
        throw new UpdateRefusedError("bad-package");
      }
      const url = `${baseOrigin}/${repo}/releases/download/v${manifest.version}/${manifest.archive}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), downloadTimeoutMs);
      try {
        const res = await fetchReleaseWithRedirects(url, {
          fetchImpl,
          allowedHosts,
          allowHttp,
          signal: controller.signal,
        });
        if (!res.ok || !res.body) {
          await res.body?.cancel().catch(() => {});
          throw new UpdateRefusedError("network");
        }
        const noFollow = fsConstants.O_NOFOLLOW ?? 0;
        const fd = openSync(destPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow, 0o600);
        const hash = createHash("sha256");
        let written = 0;
        const reader = res.body.getReader();
        onProgress?.({ transferredBytes: 0, totalBytes: manifest.size });
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            written += value.byteLength;
            if (written > manifest.size || written > MAX_ARCHIVE_BYTES) {
              throw new UpdateRefusedError("bad-package");
            }
            hash.update(value);
            let offset = 0;
            while (offset < value.byteLength) {
              offset += writeSync(fd, value, offset, value.byteLength - offset);
            }
            onProgress?.({ transferredBytes: written, totalBytes: manifest.size });
          }
          closeSync(fd);
        } catch (error) {
          try {
            closeSync(fd);
          } catch {
            // Already closed.
          }
          try {
            unlinkSync(destPath);
          } catch {
            // Ignore cleanup errors.
          }
          await reader.cancel().catch(() => {});
          if (error instanceof UpdateRefusedError) throw error;
          throw new UpdateRefusedError("network");
        }
        const actualSha = hash.digest("hex");
        if (written !== manifest.size || actualSha !== manifest.sha256) {
          try {
            unlinkSync(destPath);
          } catch {
            // Ignore cleanup errors.
          }
          throw new UpdateRefusedError("bad-package");
        }
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
