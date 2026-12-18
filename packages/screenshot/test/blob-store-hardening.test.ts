/**
 * [V6] review regression #8: the screenshot blob store validates its whole directory chain, writes
 * through an `O_EXCL|O_NOFOLLOW` descriptor until every byte is down, fsyncs, cleans up its temp file
 * on any failure, and reads back through an `O_NOFOLLOW` descriptor with a hash check.
 * `node:fs` is wrapped so short writes, a full disk and a failing fsync can be simulated.
 */
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const ctl = vi.hoisted(() => ({ maxChunk: Number.POSITIVE_INFINITY, failWriteAfter: -1, failFsync: false, writes: 0 }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const writeSync = ((fd: number, buf: Uint8Array, offset = 0, length?: number, position?: number | null) => {
    ctl.writes += 1;
    if (ctl.failWriteAfter >= 0 && ctl.writes > ctl.failWriteAfter) {
      throw Object.assign(new Error("ENOSPC: no space left on device (simulated)"), { code: "ENOSPC" });
    }
    const len = Math.min(length ?? buf.byteLength - offset, ctl.maxChunk);
    return actual.writeSync(fd, buf, offset, len, position);
  }) as typeof actual.writeSync;
  const fsyncSync = ((fd: number) => {
    if (ctl.failFsync) throw Object.assign(new Error("EIO: i/o error (simulated)"), { code: "EIO" });
    return actual.fsyncSync(fd);
  }) as typeof actual.fsyncSync;
  return { ...actual, writeSync, fsyncSync, default: { ...actual, writeSync, fsyncSync } };
});

const { BlobStoreError, readScreenshotBlob, sha256Hex, storeScreenshotBlob } = await import("../src/index.js");

const dirs: string[] = [];
afterEach(() => {
  ctl.maxChunk = Number.POSITIVE_INFINITY;
  ctl.failWriteAfter = -1;
  ctl.failFsync = false;
  ctl.writes = 0;
  while (dirs.length > 0) {
    const d = dirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

function root(): string {
  const d = mkdtempSync(path.join(tmpdir(), "chaosland-blob-"));
  dirs.push(d);
  return d;
}

const bytesOf = (n: number, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 0xff);
const leftovers = (dir: string) => readdirSync(dir).filter((f) => f.startsWith(".tmp-"));

describe("[V6] screenshot blob store hardening (review #8)", () => {
  it("keeps writing through short writes until every byte is stored, then reads it back verified", () => {
    const blobDir = path.join(root(), "blobs");
    ctl.maxChunk = 7;
    const bytes = bytesOf(1000);
    const stored = storeScreenshotBlob(blobDir, bytes);
    expect(ctl.writes).toBeGreaterThanOrEqual(Math.ceil(1000 / 7));
    expect(statSync(stored.absolutePath).size).toBe(1000);
    expect(statSync(stored.absolutePath).mode & 0o777).toBe(0o600);
    expect(readScreenshotBlob(blobDir, stored.sha256)).toEqual(bytes);
    expect(leftovers(blobDir)).toEqual([]);
  });

  it("removes the temp file and stores nothing when a write or the fsync fails", () => {
    const blobDir = path.join(root(), "blobs");
    ctl.maxChunk = 100;
    ctl.failWriteAfter = 2;
    const bytes = bytesOf(1000, 2);
    expect(() => storeScreenshotBlob(blobDir, bytes)).toThrow(/ENOSPC/);
    expect(leftovers(blobDir)).toEqual([]);
    expect(() => readScreenshotBlob(blobDir, sha256Hex(bytes))).toThrow(/找不到/);

    ctl.failWriteAfter = -1;
    ctl.failFsync = true;
    expect(() => storeScreenshotBlob(blobDir, bytes)).toThrow(/EIO/);
    expect(leftovers(blobDir)).toEqual([]);
    expect(readdirSync(blobDir)).toEqual([]);
    ctl.failFsync = false;
    expect(storeScreenshotBlob(blobDir, bytes).created).toBe(true);
  });

  it("validates the directory chain: no linked root or blobs/, private permissions, fixed name", () => {
    const base = root();
    const real = path.join(base, "real");
    mkdirSync(real);
    const linkedRoot = path.join(base, "linked-root");
    symlinkSync(real, linkedRoot);
    expect(() => storeScreenshotBlob(path.join(linkedRoot, "blobs"), bytesOf(10))).toThrow(/符号链接/);

    // A symlink above appDir must also be rejected without creating anything under the target.
    const aboveTarget = path.join(base, "above-target");
    mkdirSync(aboveTarget);
    const linkedAbove = path.join(base, "linked-above");
    symlinkSync(aboveTarget, linkedAbove);
    expect(() => storeScreenshotBlob(path.join(linkedAbove, "nested-app", "blobs"), bytesOf(10))).toThrow(/符号链接/);
    expect(readdirSync(aboveTarget)).toEqual([]);

    const appRoot = path.join(base, "app");
    mkdirSync(appRoot);
    const elsewhere = path.join(base, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, path.join(appRoot, "blobs"));
    expect(() => storeScreenshotBlob(path.join(appRoot, "blobs"), bytesOf(10))).toThrow(BlobStoreError);
    expect(readdirSync(elsewhere)).toEqual([]);

    const open = path.join(base, "open", "blobs");
    mkdirSync(open, { recursive: true, mode: 0o755 });
    chmodSync(open, 0o755);
    storeScreenshotBlob(open, bytesOf(10));
    expect(statSync(open).mode & 0o777).toBe(0o700);

    expect(() => storeScreenshotBlob(path.join(base, "pictures"), bytesOf(10))).toThrow(/必须叫 blobs/);
    expect(() => storeScreenshotBlob("relative/blobs", bytesOf(10))).toThrow(/绝对路径/);
  });

  it("never follows a link planted at the blob's name and rejects damaged or non-regular files", () => {
    const base = root();
    const blobDir = path.join(base, "blobs");
    const bytes = bytesOf(64, 3);
    const sha = sha256Hex(bytes);
    storeScreenshotBlob(blobDir, bytesOf(1));
    // A link with the right name, pointing at a file with the right content outside the store.
    const outside = path.join(base, "outside.png");
    writeFileSync(outside, bytes);
    symlinkSync(outside, path.join(blobDir, sha));
    expect(() => readScreenshotBlob(blobDir, sha)).toThrow(/不是普通文件/);
    expect(() => storeScreenshotBlob(blobDir, bytes)).toThrow(/不是普通文件/);
    rmSync(path.join(blobDir, sha));

    // Damaged content under the right name.
    writeFileSync(path.join(blobDir, sha), bytesOf(64, 4), { mode: 0o600 });
    expect(() => readScreenshotBlob(blobDir, sha)).toThrow(/已损坏/);
    expect(() => storeScreenshotBlob(blobDir, bytes)).toThrow(/已损坏/);
    rmSync(path.join(blobDir, sha));

    // A directory under the right name.
    mkdirSync(path.join(blobDir, sha));
    expect(() => readScreenshotBlob(blobDir, sha)).toThrow(/不是普通文件/);
  });

  it("refuses a stored picture that has a second name (hard link), for both reading and storing", () => {
    const base = root();
    const blobDir = path.join(base, "blobs");
    const bytes = bytesOf(128, 9);
    const stored = storeScreenshotBlob(blobDir, bytes);
    expect(readScreenshotBlob(blobDir, stored.sha256)).toEqual(bytes);
    // A second name outside the store now points at the very same file.
    const alias = path.join(base, "alias.png");
    linkSync(stored.absolutePath, alias);
    expect(statSync(stored.absolutePath).nlink).toBe(2);
    let readError: unknown;
    try {
      readScreenshotBlob(blobDir, stored.sha256);
    } catch (error) {
      readError = error;
    }
    expect(readError).toBeInstanceOf(BlobStoreError);
    expect((readError as InstanceType<typeof BlobStoreError>).code).toBe("path-escape");
    expect(() => storeScreenshotBlob(blobDir, bytes)).toThrow(/别的位置/);
    // Once the alias is gone the stored picture is usable again.
    rmSync(alias);
    expect(readScreenshotBlob(blobDir, stored.sha256)).toEqual(bytes);
    expect(storeScreenshotBlob(blobDir, bytes).created).toBe(false);
  });
});
