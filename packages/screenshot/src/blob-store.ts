import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import path from "node:path";

const SHA256_HEX = /^[0-9a-f]{64}$/;

export class BlobStoreError extends Error {
  readonly code: "invalid-blob-dir" | "invalid-hash" | "path-escape" | "hash-mismatch" | "not-found";
  constructor(code: BlobStoreError["code"], message: string) {
    super(message);
    this.name = "BlobStoreError";
    this.code = code;
  }
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function resolveBlobDir(blobDir: string): string {
  if (typeof blobDir !== "string" || blobDir.length === 0 || !path.isAbsolute(blobDir)) {
    throw new BlobStoreError("invalid-blob-dir", "截图目录必须是绝对路径");
  }
  mkdirSync(blobDir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(blobDir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new BlobStoreError("invalid-blob-dir", "截图目录不能是符号链接，且必须是文件夹");
  }
  return realpathSync(blobDir);
}

function targetPath(realDir: string, sha256: string): string {
  if (!SHA256_HEX.test(sha256)) {
    throw new BlobStoreError("invalid-hash", "截图文件编号格式不对");
  }
  const target = path.resolve(realDir, sha256);
  const rel = path.relative(realDir, target);
  if (rel !== sha256 || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new BlobStoreError("path-escape", "截图文件路径越界");
  }
  return target;
}

export type StoredBlob = {
  readonly sha256: string;
  /** Path relative to the app data directory, e.g. `blobs/<sha256>` (§3). */
  readonly relativePath: string;
  readonly absolutePath: string;
  readonly created: boolean;
};

/**
 * Content-addressed screenshot store (`blobs/<sha256>`). The file name is derived only from the
 * bytes' own hash, so no caller-supplied string ever reaches the file system path. Optional
 * `expectedSha256` must match the bytes (guards a transcription bound to a different image).
 */
export function storeScreenshotBlob(blobDir: string, bytes: Uint8Array, expectedSha256?: string): StoredBlob {
  const realDir = resolveBlobDir(blobDir);
  const sha256 = sha256Hex(bytes);
  if (expectedSha256 !== undefined && expectedSha256 !== sha256) {
    throw new BlobStoreError("hash-mismatch", "截图内容和抄写记录里的文件编号对不上");
  }
  const target = targetPath(realDir, sha256);
  const relativePath = `blobs/${sha256}`;
  try {
    const existing = lstatSync(target);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new BlobStoreError("path-escape", "截图目录里有同名的非普通文件");
    }
    if (sha256Hex(readFileSync(target)) !== sha256) {
      throw new BlobStoreError("hash-mismatch", "已存的截图文件已损坏");
    }
    return { sha256, relativePath, absolutePath: target, created: false };
  } catch (error) {
    if (error instanceof BlobStoreError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const tmp = path.join(realDir, `.tmp-${randomBytes(8).toString("hex")}`);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, target);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
  return { sha256, relativePath, absolutePath: target, created: true };
}

export function readScreenshotBlob(blobDir: string, sha256: string): Uint8Array {
  const realDir = resolveBlobDir(blobDir);
  const target = targetPath(realDir, sha256);
  let bytes: Buffer;
  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile()) throw new BlobStoreError("path-escape", "截图文件不是普通文件");
    bytes = readFileSync(target);
  } catch (error) {
    if (error instanceof BlobStoreError) throw error;
    throw new BlobStoreError("not-found", "找不到这张截图");
  }
  if (sha256Hex(bytes) !== sha256) throw new BlobStoreError("hash-mismatch", "截图文件已损坏");
  return new Uint8Array(bytes);
}
