import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";

const SHA256_HEX = /^[0-9a-f]{64}$/;
/** Name of the content-addressed directory under the app data root (`<root>/blobs/<sha256>`). */
export const BLOB_DIR_NAME = "blobs";
/** Upper bound for one screenshot file. */
export const MAX_BLOB_BYTES = 64 * 1024 * 1024;

const WRITE_FLAGS = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW;
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW;

export class BlobStoreError extends Error {
  readonly code:
    | "invalid-blob-dir"
    | "invalid-hash"
    | "path-escape"
    | "hash-mismatch"
    | "not-found"
    | "too-large"
    | "write-failed";
  constructor(code: BlobStoreError["code"], message: string) {
    super(message);
    this.name = "BlobStoreError";
    this.code = code;
  }
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/** A directory we own: real directory (not a link), owned by this user, never group/world-accessible. */
function assertPrivateDir(dir: string, label: string): void {
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new BlobStoreError("invalid-blob-dir", `${label}不能是符号链接，且必须是文件夹`);
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (uid !== undefined && st.uid !== uid) throw new BlobStoreError("invalid-blob-dir", `${label}不属于当前用户`);
  if ((st.mode & 0o077) !== 0) {
    chmodSync(dir, 0o700);
    if ((lstatSync(dir).mode & 0o077) !== 0) throw new BlobStoreError("invalid-blob-dir", `${label}的权限无法收紧`);
  }
}

const DARWIN_SYSTEM_ROOT_LINKS: Readonly<Record<string, string>> = {
  "/var": "private/var",
  "/tmp": "private/tmp",
  "/etc": "private/etc",
};

function isDarwinSystemRootLink(dirPath: string): boolean {
  if (process.platform !== "darwin") return false;
  const expectedTarget = DARWIN_SYSTEM_ROOT_LINKS[dirPath];
  if (!expectedTarget) return false;
  try {
    return readlinkSync(dirPath) === expectedTarget;
  } catch {
    return false;
  }
}

/** Walks every existing segment from filesystem root down to `targetPath` and rejects any symlink. */
function assertNoSymlinkChain(targetPath: string): void {
  const parsed = path.parse(targetPath);
  const rest = targetPath.slice(parsed.root.length);
  const segments = rest.split(path.sep).filter((s) => s.length > 0);
  let cur = parsed.root;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(cur);
    } catch (error) {
      if (errnoCode(error) === "ENOENT") return;
      throw error;
    }
    if (st.isSymbolicLink()) {
      if (isDarwinSystemRootLink(cur)) continue;
      throw new BlobStoreError("invalid-blob-dir", "截图目录及其上层路径不能包含符号链接");
    }
    if (!st.isDirectory()) {
      throw new BlobStoreError("invalid-blob-dir", "截图目录及其上层路径必须都是文件夹");
    }
  }
}

/**
 * Validates the whole directory chain of `<root>/blobs`:
 * - `blobDir` is absolute and named `blobs`;
 * - no component anywhere along `<root>/blobs` may be a symlink (except macOS system root links
 *   `/var`, `/tmp`, `/etc`);
 * - `blobs/` is created `0o700` when missing, must be a real directory owned by this user, and its
 *   `realpath` must match `<realpath(root)>/blobs`.
 * Returns the canonical `blobs/` directory.
 */
function resolveBlobDir(blobDir: string): string {
  if (typeof blobDir !== "string" || blobDir.length === 0 || !path.isAbsolute(blobDir)) {
    throw new BlobStoreError("invalid-blob-dir", "截图目录必须是绝对路径");
  }
  const normalized = path.normalize(blobDir).replace(/[\\/]+$/, "");
  if (path.basename(normalized) !== BLOB_DIR_NAME) {
    throw new BlobStoreError("invalid-blob-dir", `截图目录必须叫 ${BLOB_DIR_NAME}`);
  }
  // Check existing ancestors BEFORE creating anything so mkdirSync never follows an ancestor symlink.
  assertNoSymlinkChain(normalized);
  const root = path.dirname(normalized);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  assertNoSymlinkChain(root);
  const rootStat = lstatSync(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new BlobStoreError("invalid-blob-dir", "应用数据目录不能是符号链接，且必须是文件夹");
  }
  const realRoot = realpathSync(root);
  const expected = path.join(realRoot, BLOB_DIR_NAME);
  try {
    mkdirSync(expected, { mode: 0o700 });
  } catch (error) {
    if (errnoCode(error) !== "EEXIST") throw error;
  }
  assertNoSymlinkChain(normalized);
  assertPrivateDir(expected, "截图目录");
  const viaCaller = lstatSync(normalized);
  if (viaCaller.isSymbolicLink()) throw new BlobStoreError("invalid-blob-dir", "截图目录不能是符号链接，且必须是文件夹");
  if (realpathSync(normalized) !== expected || realpathSync(expected) !== expected) {
    throw new BlobStoreError("path-escape", "截图目录指向了别的位置");
  }
  return expected;
}

function targetPath(realDir: string, sha256: string): string {
  if (typeof sha256 !== "string" || !SHA256_HEX.test(sha256)) {
    throw new BlobStoreError("invalid-hash", "截图文件编号格式不对");
  }
  const target = path.resolve(realDir, sha256);
  const rel = path.relative(realDir, target);
  if (rel !== sha256 || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new BlobStoreError("path-escape", "截图文件路径越界");
  }
  return target;
}

function fsyncDirBestEffort(dir: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dir, constants.O_RDONLY);
    fsyncSync(fd);
  } catch {
    // Some platforms cannot fsync a directory; the file itself was already fsynced.
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/** Opens without following links, checks the descriptor is a regular file, reads it all, verifies the hash. */
function readVerified(target: string, sha256: string): Uint8Array {
  let fd: number;
  try {
    fd = openSync(target, READ_FLAGS);
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT") throw new BlobStoreError("not-found", "找不到这张截图");
    if (code === "ELOOP" || code === "EMLINK") throw new BlobStoreError("path-escape", "截图文件不是普通文件");
    throw error;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new BlobStoreError("path-escape", "截图文件不是普通文件");
    // A second name (hard link) could make the stored picture the same file as something outside the store.
    if (st.nlink !== 1) throw new BlobStoreError("path-escape", "截图文件同时存在于别的位置");
    if (st.size > MAX_BLOB_BYTES) throw new BlobStoreError("too-large", "截图文件太大");
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = readSync(fd, buf, off, st.size - off, off);
      if (n <= 0) break;
      off += n;
    }
    // A file that grew or shrank while being read is treated as damaged.
    if (off !== st.size || readSync(fd, Buffer.alloc(1), 0, 1, off) !== 0) {
      throw new BlobStoreError("hash-mismatch", "截图文件已损坏");
    }
    if (sha256Hex(buf) !== sha256) throw new BlobStoreError("hash-mismatch", "截图文件已损坏");
    // Still the same single-name file after reading (not swapped or given another name meanwhile).
    const after = fstatSync(fd);
    if (after.ino !== st.ino || after.dev !== st.dev || after.nlink !== 1 || after.size !== st.size) {
      throw new BlobStoreError("path-escape", "截图文件在读取时被替换了");
    }
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  } finally {
    closeSync(fd);
  }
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
 *
 * Writes go to a fresh temp file opened `O_CREAT|O_EXCL|O_WRONLY|O_NOFOLLOW` (`0o600`), written in a
 * loop until every byte is down (no short writes), checked to be a regular file via `fstat` on the
 * descriptor, `fsync`ed, then atomically renamed to `<sha256>`; the directory is `fsync`ed best
 * effort, and the stored name is reopened without following links and must be that very file with a
 * single name. Any failure removes the temp file. Reads and writes both refuse symbolic links and
 * hard-link aliases (`nlink > 1`).
 */
export function storeScreenshotBlob(blobDir: string, bytes: Uint8Array, expectedSha256?: string): StoredBlob {
  if (!(bytes instanceof Uint8Array)) throw new BlobStoreError("write-failed", "截图内容格式不对");
  if (bytes.byteLength > MAX_BLOB_BYTES) throw new BlobStoreError("too-large", "截图文件太大");
  const realDir = resolveBlobDir(blobDir);
  const sha256 = sha256Hex(bytes);
  if (expectedSha256 !== undefined && expectedSha256 !== sha256) {
    throw new BlobStoreError("hash-mismatch", "截图内容和抄写记录里的文件编号对不上");
  }
  const target = targetPath(realDir, sha256);
  const relativePath = `${BLOB_DIR_NAME}/${sha256}`;
  try {
    readVerified(target, sha256);
    return { sha256, relativePath, absolutePath: target, created: false };
  } catch (error) {
    if (!(error instanceof BlobStoreError) || error.code !== "not-found") {
      if (error instanceof BlobStoreError && error.code === "hash-mismatch") {
        throw new BlobStoreError("hash-mismatch", "已存的截图文件已损坏");
      }
      throw error;
    }
  }

  const tmp = path.join(realDir, `.tmp-${randomBytes(12).toString("hex")}`);
  let fd: number | undefined;
  let renamed = false;
  try {
    fd = openSync(tmp, WRITE_FLAGS, 0o600);
    const tmpStat = fstatSync(fd);
    if (!tmpStat.isFile() || tmpStat.nlink !== 1) throw new BlobStoreError("path-escape", "临时文件不是普通文件");
    let off = 0;
    while (off < bytes.byteLength) {
      const n = writeSync(fd, bytes, off, bytes.byteLength - off);
      if (n <= 0) throw new BlobStoreError("write-failed", "截图没有写完整");
      off += n;
    }
    const st = fstatSync(fd);
    if (!st.isFile() || st.size !== bytes.byteLength) throw new BlobStoreError("write-failed", "截图没有写完整");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, target);
    renamed = true;
    fsyncDirBestEffort(realDir);
    // The stored name must now be exactly the file just written (no link, no second name).
    let check: number;
    try {
      check = openSync(target, READ_FLAGS);
    } catch {
      throw new BlobStoreError("path-escape", "截图文件不是普通文件");
    }
    try {
      const st = fstatSync(check);
      if (!st.isFile() || st.nlink !== 1 || st.ino !== tmpStat.ino || st.dev !== tmpStat.dev) {
        throw new BlobStoreError("path-escape", "截图文件写入后被替换了");
      }
    } finally {
      closeSync(check);
    }
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    if (!renamed) {
      try {
        unlinkSync(tmp);
      } catch {
        // never created, or already gone
      }
    }
  }
  return { sha256, relativePath, absolutePath: target, created: true };
}

/** Reads `blobs/<sha256>` without following links and returns the bytes only if their hash matches the name. */
export function readScreenshotBlob(blobDir: string, sha256: string): Uint8Array {
  const realDir = resolveBlobDir(blobDir);
  const target = targetPath(realDir, sha256);
  return readVerified(target, sha256);
}
