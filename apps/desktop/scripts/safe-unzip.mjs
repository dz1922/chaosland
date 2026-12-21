// Controlled unpacking of an update package (plain Node: `node:fs` + `node:zlib`; no system tool writes to disk).
//
// Shipped inside the app next to the replacing helper and used by `src/update-service.ts`. Every rule is enforced
// by this code, before or while bytes reach the disk:
//
//   1. The central directory is read first (end record, ZIP64 end record when present): entry count, its size and the
//      declared unpacked total are checked against hard limits, and every entry is checked before anything is written:
//      a clean relative name under the one expected top folder (no absolute name, `..`, `.`, empty part, NUL / control
//      character, backslash, `__MACOSX`, or duplicate — also when only letter case differs), Unix entry types only
//      (plain file, folder, link: a pipe, device, socket or set-id bit is refused), stored (0) or deflated (8) data
//      only, no encryption; a folder entry is stored (0) with both sizes 0; a stored entry's two sizes are equal.
//   1b. Every entry's local header — folders included — is read and compared with the central directory: signature,
//      name (byte for byte), method and general-purpose flags must be identical (no encryption); without a data
//      descriptor (flag bit 3) its CRC-32 and both sizes (through its own ZIP64 field 0x0001 when saturated) must equal
//      the central directory's, with one they must each be 0 or equal.
//   2. Every link's target is read into memory and checked before anything is written: relative, and — resolved
//      against the link's own folder — strictly inside the top folder. No entry may sit "under" a link.
//   3. Folders and plain files are written first. Before each one, every level of its path below the destination is
//      checked with `lstat` (a real folder, never a link); files are created with
//      O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW and streamed through zlib while the real unpacked bytes are counted:
//      the moment one file exceeds its declared size or 1 GiB, or the whole package exceeds 3 GiB, the stream is
//      stopped (whatever the headers claim) and everything unpacked so far is removed. Size and CRC-32 must match,
//      and the compressed stream must be used up exactly (no data after its end, nothing missing). The package is read
//      through one shared handle; a stopped read is waited for before that handle is closed (never closed under a
//      read still in flight).
//   4. Links are created last. Before each one, its folder's real path (`realpath(3)`, `realpathSync.native`) must be
//      inside the real top folder, and its target is walked step by step as the system will resolve it (a link met on
//      the way is followed, `..` leaves the real folder reached so far) and must stay strictly inside. After all are
//      written, each is checked again with `lstat` + `realpathSync.native`: it must resolve (no dangling or looping
//      link) strictly inside the real top folder (a prefix such as `/x/stage-1` vs `/x/stage-10` does not count).
//
// Any failure throws `UnzipError` with a fixed code (never a path or a name) and removes the top folder it created.

import {
  chmodSync,
  closeSync,
  createReadStream,
  fchmodSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  read,
  readlinkSync,
  readSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, posix, relative, sep } from "node:path";
import * as zlib from "node:zlib";

export const UNZIP_LIMITS = Object.freeze({
  maxEntries: 200_000,
  maxTotalBytes: 3 * 1024 * 1024 * 1024,
  maxFileBytes: 1024 * 1024 * 1024,
  maxLinkBytes: 4096,
  maxCentralDirBytes: 64 * 1024 * 1024,
  maxNameBytes: 1024,
  maxDepth: 64,
});

/** Thrown with a fixed code only. */
export class UnzipError extends Error {
  constructor(code) {
    super(code);
    this.name = "UnzipError";
    this.code = code;
  }
}

const bad = (code = "bad-package") => new UnzipError(code);

const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;
const SIG_DATA_DESC = 0x08074b50;
const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
const S_IFLNK = 0o120000;
const UTF8 = new TextDecoder("utf-8", { fatal: true });

// ---------------------------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** CRC-32 (zlib's own when this runtime has it). */
export function crc32(data, value = 0) {
  if (typeof zlib.crc32 === "function") return zlib.crc32(data, value);
  let c = (value ^ 0xffffffff) >>> 0;
  for (let i = 0; i < data.length; i += 1) c = (CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8)) >>> 0;
  return (c ^ 0xffffffff) >>> 0;
}

function readAt(fd, position, length) {
  const buf = Buffer.alloc(length);
  let off = 0;
  while (off < length) {
    const n = readSync(fd, buf, off, length - off, position + off);
    if (n <= 0) throw bad();
    off += n;
  }
  return buf;
}

function u64(buf, at) {
  const v = buf.readBigUInt64LE(at);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw bad();
  return Number(v);
}

/** True only when `target` is strictly below `root` (equal, outside, or a mere name prefix is not inside). */
export function isStrictlyInside(root, target) {
  const rel = relative(root, target);
  return rel !== "" && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

function isInsideOrEqual(root, target) {
  return root === target || isStrictlyInside(root, target);
}

// ---------------------------------------------------------------------------------------------------------------
// 1. Names and the central directory
// ---------------------------------------------------------------------------------------------------------------

/**
 * Checks one entry name (as stored, `/`-separated; a folder ends with `/`) and returns its parts. The first part must
 * be `top`. Anything unusual → UnzipError("bad-package").
 */
export function checkEntryName(name, options = {}) {
  const top = options.top ?? "chaosland.app";
  const maxDepth = options.maxDepth ?? UNZIP_LIMITS.maxDepth;
  if (typeof name !== "string" || name.length === 0) throw bad();
  if (Buffer.byteLength(name, "utf8") > (options.maxNameBytes ?? UNZIP_LIMITS.maxNameBytes)) throw bad();
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what is refused here.
  if (name.startsWith("/") || name.includes("\\") || /[\x00-\x1f\x7f]/.test(name)) throw bad();
  const body = name.endsWith("/") ? name.slice(0, -1) : name;
  const parts = body.split("/");
  if (parts.length > maxDepth) throw bad();
  for (const p of parts) {
    if (p === "" || p === "." || p === ".." || p === "__MACOSX" || Buffer.byteLength(p, "utf8") > 255) throw bad();
  }
  if (parts[0] !== top) throw bad();
  return parts;
}

function findEnd(fd, size) {
  if (size < 22) throw bad();
  const tailLen = Math.min(size, 22 + 0xffff);
  const tailStart = size - tailLen;
  const tail = readAt(fd, tailStart, tailLen);
  for (let i = tail.length - 22; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) !== SIG_EOCD) continue;
    if (i + 22 + tail.readUInt16LE(i + 20) !== tail.length) continue;
    const end = {
      pos: tailStart + i,
      disk: tail.readUInt16LE(i + 4),
      cdDisk: tail.readUInt16LE(i + 6),
      entriesOnDisk: tail.readUInt16LE(i + 8),
      entries: tail.readUInt16LE(i + 10),
      cdSize: tail.readUInt32LE(i + 12),
      cdOffset: tail.readUInt32LE(i + 16),
      limit: tailStart + i,
    };
    const saturated =
      end.disk === 0xffff ||
      end.cdDisk === 0xffff ||
      end.entriesOnDisk === 0xffff ||
      end.entries === 0xffff ||
      end.cdSize === 0xffffffff ||
      end.cdOffset === 0xffffffff;
    const loc = end.pos >= 20 ? readAt(fd, end.pos - 20, 20) : null;
    const hasLocator =
      loc !== null && loc.readUInt32LE(0) === SIG_ZIP64_LOCATOR && (saturated || end.cdOffset + end.cdSize <= end.pos - 20);
    if (!saturated && !hasLocator) return end;
    if (!hasLocator || loc.readUInt32LE(4) !== 0 || loc.readUInt32LE(16) !== 1) throw bad();
    const recOff = u64(loc, 8);
    if (recOff + 56 > end.pos - 20) throw bad();
    const rec = readAt(fd, recOff, 56);
    if (rec.readUInt32LE(0) !== SIG_ZIP64_EOCD) throw bad();
    const recSize = u64(rec, 4);
    if (recSize < 44 || recOff + 12 + recSize !== end.pos - 20) throw bad();
    const z64 = {
      pos: end.pos,
      disk: rec.readUInt32LE(16),
      cdDisk: rec.readUInt32LE(20),
      entriesOnDisk: u64(rec, 24),
      entries: u64(rec, 32),
      cdSize: u64(rec, 40),
      cdOffset: u64(rec, 48),
      limit: recOff,
    };
    if (end.disk !== 0xffff && end.disk !== z64.disk) throw bad();
    if (end.cdDisk !== 0xffff && end.cdDisk !== z64.cdDisk) throw bad();
    if (end.entriesOnDisk !== 0xffff && end.entriesOnDisk !== z64.entriesOnDisk) throw bad();
    if (end.entries !== 0xffff && end.entries !== z64.entries) throw bad();
    if (end.cdSize !== 0xffffffff && end.cdSize !== z64.cdSize) throw bad();
    if (end.cdOffset !== 0xffffffff && end.cdOffset !== z64.cdOffset) throw bad();
    return z64;
  }
  throw bad();
}

/**
 * Reads and checks the whole central directory of the open package `fd` (`size` bytes). Returns the entries:
 * `{ name, parts, type: "dir" | "file" | "link", mode, method, crc, compressedSize, size, localOffset, nameBytes }`.
 */
export function readCentralDirectory(fd, size, options = {}) {
  const limits = { ...UNZIP_LIMITS, ...(options.limits ?? {}) };
  const top = options.top ?? "chaosland.app";
  const end = findEnd(fd, size);
  if (end.disk !== 0 || end.cdDisk !== 0 || end.entriesOnDisk !== end.entries) throw bad();
  if (end.entries <= 0 || end.entries > limits.maxEntries) throw bad();
  if (end.cdSize <= 0 || end.cdSize > limits.maxCentralDirBytes || end.cdOffset + end.cdSize > end.limit) throw bad();
  const cd = readAt(fd, end.cdOffset, end.cdSize);
  const entries = [];
  const seen = new Set();
  let declaredTotal = 0;
  let pos = 0;
  for (let n = 0; n < end.entries; n += 1) {
    if (pos + 46 > cd.length || cd.readUInt32LE(pos) !== SIG_CENTRAL) throw bad();
    const madeBy = cd.readUInt16LE(pos + 4);
    const flags = cd.readUInt16LE(pos + 8);
    const method = cd.readUInt16LE(pos + 10);
    const crc = cd.readUInt32LE(pos + 16);
    let compressedSize = cd.readUInt32LE(pos + 20);
    let uncompressedSize = cd.readUInt32LE(pos + 24);
    const nameLen = cd.readUInt16LE(pos + 28);
    const extraLen = cd.readUInt16LE(pos + 30);
    const commentLen = cd.readUInt16LE(pos + 32);
    let diskStart = cd.readUInt16LE(pos + 34);
    const external = cd.readUInt32LE(pos + 38);
    let localOffset = cd.readUInt32LE(pos + 42);
    const nameStart = pos + 46;
    const extraStart = nameStart + nameLen;
    const next = extraStart + extraLen + commentLen;
    if (next > cd.length) throw bad();
    // Encrypted (bit 0) or strongly encrypted (bit 6) data, or a method other than stored / deflated.
    if ((flags & 0x0041) !== 0 || (method !== 0 && method !== 8)) throw bad();
    // ZIP64 extra field: only the values whose 32-bit field is saturated, in this order.
    let hasZip64 = false;
    for (let e = extraStart; e + 4 <= extraStart + extraLen; ) {
      const id = cd.readUInt16LE(e);
      const len = cd.readUInt16LE(e + 2);
      if (e + 4 + len > extraStart + extraLen) throw bad();
      if (id === 0x0001) {
        if (hasZip64) throw bad();
        hasZip64 = true;
        let at = e + 4;
        const take = () => {
          if (at + 8 > e + 4 + len) throw bad();
          const v = u64(cd, at);
          at += 8;
          return v;
        };
        if (uncompressedSize === 0xffffffff) uncompressedSize = take();
        if (compressedSize === 0xffffffff) compressedSize = take();
        if (localOffset === 0xffffffff) localOffset = take();
        if (diskStart === 0xffff) {
          if (at + 4 > e + 4 + len) throw bad();
          diskStart = cd.readUInt32LE(at);
        }
      }
      e += 4 + len;
    }
    if (diskStart !== 0) throw bad();
    if (uncompressedSize === 0xffffffff || compressedSize === 0xffffffff || localOffset === 0xffffffff) throw bad();
    const nameBytes = cd.subarray(nameStart, extraStart);
    let name;
    try {
      name = UTF8.decode(nameBytes);
    } catch {
      throw bad();
    }
    const parts = checkEntryName(name, { top, maxDepth: limits.maxDepth, maxNameBytes: limits.maxNameBytes });
    // Unix entries only: the type and permission bits live in the upper half of the external attributes.
    if (madeBy >> 8 !== 3) throw bad();
    const unixMode = external >>> 16;
    const fmt = unixMode & S_IFMT;
    let type;
    if (fmt === S_IFDIR) type = "dir";
    else if (fmt === S_IFREG) type = "file";
    else if (fmt === S_IFLNK) type = "link";
    else if (fmt === 0) type = name.endsWith("/") ? "dir" : "file";
    else throw bad();
    if ((type === "dir") !== name.endsWith("/")) throw bad();
    if ((unixMode & 0o7000) !== 0) throw bad();
    let mode = unixMode & 0o777;
    if (mode === 0) mode = type === "dir" ? 0o755 : 0o644;
    if (type === "dir" && (method !== 0 || uncompressedSize !== 0 || compressedSize !== 0)) throw bad();
    if (method === 0 && compressedSize !== uncompressedSize) throw bad();
    if (method === 8 && compressedSize === 0) throw bad();
    if (type === "link" && (uncompressedSize <= 0 || uncompressedSize > limits.maxLinkBytes)) throw bad();
    if (type === "file" && uncompressedSize > limits.maxFileBytes) throw bad();
    declaredTotal += uncompressedSize;
    if (declaredTotal > limits.maxTotalBytes) throw bad();
    if (localOffset + 30 > end.cdOffset || compressedSize > end.cdOffset) throw bad();
    const key = parts.join("/").normalize("NFC").toLowerCase();
    if (seen.has(key)) throw bad();
    seen.add(key);
    entries.push({
      name,
      parts,
      key,
      type,
      mode,
      flags,
      method,
      crc,
      compressedSize,
      size: uncompressedSize,
      localOffset,
      zip64: hasZip64,
      nameBytes: Buffer.from(nameBytes),
    });
    pos = next;
  }
  if (pos !== cd.length) throw bad();
  // Nothing may sit "under" a link (it would be written through it).
  const links = new Set(entries.filter((e) => e.type === "link").map((e) => e.key));
  if (links.size > 0) {
    for (const e of entries) {
      const segs = e.key.split("/");
      for (let i = 1; i < segs.length; i += 1) if (links.has(segs.slice(0, i).join("/"))) throw bad();
    }
  }
  return { entries, declaredTotal, dataLimit: end.cdOffset };
}

/**
 * Start of an entry's data, after checking its local header against the central directory: signature, name (byte for
 * byte), method and flags identical (never encrypted); CRC-32 and both sizes — read through the local header's own
 * ZIP64 field (0x0001) when a 32-bit size is saturated — equal to the central directory's, or (only with a data
 * descriptor, flag bit 3) each 0 or equal. Folder entries are checked the same way.
 */
export function dataStartOf(fd, entry, dataLimit) {
  if (entry.localOffset + 30 > dataLimit) throw bad();
  const head = readAt(fd, entry.localOffset, 30);
  if (head.readUInt32LE(0) !== SIG_LOCAL) throw bad();
  const flags = head.readUInt16LE(6);
  if (flags !== entry.flags || (flags & 0x0041) !== 0) throw bad();
  if (head.readUInt16LE(8) !== entry.method) throw bad();
  const crc = head.readUInt32LE(14);
  let compressedSize = head.readUInt32LE(18);
  let size = head.readUInt32LE(22);
  const nameLen = head.readUInt16LE(26);
  const extraLen = head.readUInt16LE(28);
  if (nameLen !== entry.nameBytes.length) throw bad();
  if (entry.localOffset + 30 + nameLen + extraLen > dataLimit) throw bad();
  const rest = readAt(fd, entry.localOffset + 30, nameLen + extraLen);
  if (!rest.subarray(0, nameLen).equals(entry.nameBytes)) throw bad();
  const extra = rest.subarray(nameLen);
  let zip64 = null;
  for (let e = 0; e + 4 <= extra.length; ) {
    const id = extra.readUInt16LE(e);
    const len = extra.readUInt16LE(e + 2);
    if (e + 4 + len > extra.length) throw bad();
    if (id === 0x0001) {
      if (zip64) throw bad();
      zip64 = extra.subarray(e + 4, e + 4 + len);
    }
    e += 4 + len;
  }
  if (size === 0xffffffff || compressedSize === 0xffffffff) {
    // In a local header the ZIP64 field holds both sizes (unpacked first).
    if (!zip64 || zip64.length < 16) throw bad();
    if (size === 0xffffffff) size = u64(zip64, 0);
    if (compressedSize === 0xffffffff) compressedSize = u64(zip64, 8);
  }
  const pairs = [
    [crc, entry.crc],
    [compressedSize, entry.compressedSize],
    [size, entry.size],
  ];
  const descriptor = (flags & 0x0008) !== 0;
  for (const [local, central] of pairs) {
    if (local === central) continue;
    if (descriptor && local === 0) continue;
    throw bad();
  }
  const start = entry.localOffset + 30 + nameLen + extraLen;
  if (start + entry.compressedSize > dataLimit) throw bad();
  if (descriptor) {
    const descOff = start + entry.compressedSize;
    const isZip64 = Boolean(zip64 || entry.zip64 || entry.compressedSize >= 0xffffffff || entry.size >= 0xffffffff);
    const bodyLen = isZip64 ? 20 : 12;
    const checkDesc = (buf, at) => {
      const dCrc = buf.readUInt32LE(at);
      if (dCrc !== entry.crc) return false;
      if (isZip64) {
        return (
          buf.readBigUInt64LE(at + 4) === BigInt(entry.compressedSize) && buf.readBigUInt64LE(at + 12) === BigInt(entry.size)
        );
      }
      return buf.readUInt32LE(at + 4) === entry.compressedSize && buf.readUInt32LE(at + 8) === entry.size;
    };
    let ok = false;
    if (descOff + 4 + bodyLen <= dataLimit) {
      const signed = readAt(fd, descOff, 4 + bodyLen);
      if (signed.readUInt32LE(0) === SIG_DATA_DESC && checkDesc(signed, 4)) ok = true;
    }
    if (!ok && descOff + bodyLen <= dataLimit) {
      const unsigned = readAt(fd, descOff, bodyLen);
      if (checkDesc(unsigned, 0)) ok = true;
    }
    if (!ok) throw bad();
  }
  return start;
}

/** A link's target, read into memory (at most `maxLinkBytes`), with its size and CRC checked. */
function readLinkTarget(fd, entry, dataLimit, limits) {
  const start = dataStartOf(fd, entry, dataLimit);
  if (entry.compressedSize > limits.maxLinkBytes * 2 + 64) throw bad();
  const raw = readAt(fd, start, entry.compressedSize);
  let data;
  try {
    if (entry.method === 8) {
      const out = zlib.inflateRawSync(raw, { maxOutputLength: limits.maxLinkBytes, info: true });
      // The compressed data must be used up exactly (nothing after the end of the stream).
      if (out.engine.bytesWritten !== raw.length) throw bad();
      data = out.buffer;
    } else {
      data = raw;
    }
  } catch {
    throw bad();
  }
  if (data.length !== entry.size || crc32(data) !== entry.crc) throw bad();
  let target;
  try {
    target = UTF8.decode(data);
  } catch {
    throw bad();
  }
  return target;
}

/**
 * A link target must be relative, free of control characters, and — resolved lexically from the link's own folder
 * — strictly inside the top folder.
 */
export function checkLinkTarget(linkParts, target) {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are refused.
  if (typeof target !== "string" || target.length === 0 || /[\x00-\x1f\x7f]/.test(target) || target.includes("\\")) {
    throw bad();
  }
  if (target.startsWith("/")) throw bad();
  const top = linkParts[0];
  const resolved = posix.normalize(posix.join(...linkParts.slice(0, -1), target));
  if (resolved === top || !resolved.startsWith(`${top}/`) || resolved.split("/").includes("..")) throw bad();
  return resolved;
}

// ---------------------------------------------------------------------------------------------------------------
// 2–4. Writing
// ---------------------------------------------------------------------------------------------------------------

/**
 * Where `target` (a relative link text) leads from the real folder `fromDir`, walked step by step as the system does:
 * an existing link met on the way is followed (its own text walked from its folder, relative only), `..` leaves the
 * real folder reached so far, a part that does not exist yet is taken as written. Every step must stay inside (or
 * at) `realTop`; at most 40 links are followed. Returns the real path reached; otherwise UnzipError.
 */
export function resolveRealTarget(realTop, fromDir, target, budget = { links: 40 }) {
  if (typeof target !== "string" || target.length === 0 || target.startsWith("/")) throw bad();
  let cur = fromDir;
  for (const seg of target.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      cur = dirname(cur);
    } else {
      const next = join(cur, seg);
      const st = lstatSync(next, { throwIfNoEntry: false });
      if (st?.isSymbolicLink()) {
        budget.links -= 1;
        if (budget.links < 0) throw bad();
        let text;
        try {
          text = readlinkSync(next);
        } catch {
          throw bad();
        }
        cur = resolveRealTarget(realTop, cur, text, budget);
      } else {
        cur = next;
      }
    }
    if (!isInsideOrEqual(realTop, cur)) throw bad();
  }
  return cur;
}

/** Every level from `root` down to `parts` is a real folder (created 0700 when missing); never a link. */
function ensureDirChain(root, parts) {
  let cur = root;
  for (const p of parts) {
    cur = join(cur, p);
    let st = lstatSync(cur, { throwIfNoEntry: false });
    if (!st) {
      mkdirSync(cur, { mode: 0o700 });
      st = lstatSync(cur, { throwIfNoEntry: false });
    }
    if (!st || st.isSymbolicLink() || !st.isDirectory()) throw bad();
  }
  return cur;
}

/**
 * Reads through the package's own handle and never closes it (the package stays open for the next entry). Every
 * read in flight is recorded; `drain()` refuses new reads (`closed`) and waits until the last one has finished, so
 * the handle is never closed — and its number never reused — under a read that is still running.
 */
export function sharedFdReader() {
  let closed = false;
  let inFlightRead = null;
  const pending = new Set();
  const fsImpl = {
    read(fd, buffer, offset, length, position, callback) {
      if (closed) {
        const error = new Error("closed");
        error.code = "EBADF";
        process.nextTick(callback, error);
        return;
      }
      const done = new Promise((resolve) => {
        read(fd, buffer, offset, length, position, (error, bytesRead, buf) => {
          resolve();
          callback(error, bytesRead, buf);
        });
      });
      inFlightRead = done;
      pending.add(done);
      done.finally(() => pending.delete(done));
    },
    close: (_fd, cb) => cb(null),
  };
  return {
    fs: fsImpl,
    get pending() {
      return pending.size;
    },
    async drain() {
      closed = true;
      await inFlightRead?.catch(() => undefined);
      while (pending.size > 0) await Promise.all([...pending]).catch(() => undefined);
    },
  };
}

/** Streams one entry's data into `outFd`, counting the real unpacked bytes; stops at once past any limit. */
function streamEntry(fd, start, entry, outFd, cap, totals, limits, onBytes, reader) {
  return new Promise((resolve, reject) => {
    let written = 0;
    let crc = 0;
    let settled = false;
    if (entry.compressedSize === 0) {
      if (entry.method !== 0 || entry.size !== 0 || entry.crc !== 0) reject(bad());
      else resolve();
      return;
    }
    const source = createReadStream(null, {
      fd,
      start,
      end: start + entry.compressedSize - 1,
      autoClose: false,
      emitClose: false,
      fs: reader.fs,
      highWaterMark: 1024 * 1024,
    });
    const inflate = entry.method === 8 ? zlib.createInflateRaw({ chunkSize: 64 * 1024 }) : null;
    const out = inflate ? source.pipe(inflate) : source;
    let fed = 0;
    source.on("data", (chunk) => {
      fed += chunk.length;
    });
    const stop = (error) => {
      if (settled) return;
      settled = true;
      source.unpipe?.();
      source.destroy();
      inflate?.destroy();
      if (error) reject(error);
      else resolve();
    };
    source.on("error", () => stop(bad()));
    inflate?.on("error", () => stop(bad()));
    out.on("data", (chunk) => {
      if (settled) return;
      // Counted before anything is written: one byte over the limit and nothing more reaches the disk.
      if (written + chunk.length > cap) {
        stop(bad("too-large"));
        return;
      }
      if (totals.written + chunk.length > limits.maxTotalBytes) {
        stop(bad("too-large"));
        return;
      }
      let off = 0;
      try {
        while (off < chunk.length) off += writeSync(outFd, chunk, off, chunk.length - off);
      } catch {
        stop(bad("write-failed"));
        return;
      }
      written += chunk.length;
      totals.written += chunk.length;
      crc = crc32(chunk, crc);
      onBytes?.(totals.written);
    });
    out.on("end", () => {
      if (settled) return;
      // The real unpacked bytes, the compressed bytes read and the compressed bytes the inflater used up must all
      // match what the central directory declares (no data after the end of the stream, nothing missing).
      const used = inflate ? inflate.bytesWritten : fed;
      if (written !== entry.size || crc !== entry.crc || fed !== entry.compressedSize || used !== entry.compressedSize) {
        stop(bad());
      } else {
        stop(null);
      }
    });
  });
}

/**
 * Unpacks `zipPath` into `destDir` (an existing real folder of this process, free of links, which must not yet hold
 * `top`). Returns `{ files, dirs, links, bytes }`. On any failure everything it wrote is removed and UnzipError thrown.
 * `options`: `{ top = "chaosland.app", limits, onBytes(totalWritten) }`.
 */
export async function safeUnzip(zipPath, destDir, options = {}) {
  const limits = { ...UNZIP_LIMITS, ...(options.limits ?? {}) };
  const top = options.top ?? "chaosland.app";
  const dst = lstatSync(destDir, { throwIfNoEntry: false });
  if (!dst || dst.isSymbolicLink() || !dst.isDirectory()) throw bad("bad-destination");
  let realDest;
  try {
    realDest = realpathSync.native(destDir);
  } catch {
    throw bad("bad-destination");
  }
  if (realDest !== destDir) throw bad("bad-destination");
  const topPath = join(destDir, top);
  if (lstatSync(topPath, { throwIfNoEntry: false })) throw bad("bad-destination");

  let fd;
  try {
    fd = openSync(zipPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch {
    throw bad();
  }
  let created = false;
  const reader = sharedFdReader();
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw bad();
    const { entries, dataLimit } = readCentralDirectory(fd, st.size, { top, limits });

    // Links: every target read into memory and checked before anything is written.
    const links = [];
    for (const e of entries) {
      if (e.type !== "link") continue;
      const target = readLinkTarget(fd, e, dataLimit, limits);
      checkLinkTarget(e.parts, target);
      links.push({ entry: e, target });
    }

    // Folders and plain files.
    created = true;
    const totals = { written: 0 };
    const dirModes = new Map();
    let files = 0;
    for (const e of entries) {
      if (e.type === "dir") {
        // A folder's local header is checked like any other (it carries no data).
        dataStartOf(fd, e, dataLimit);
        ensureDirChain(destDir, e.parts);
        dirModes.set(join(destDir, ...e.parts), e.mode);
        continue;
      }
      if (e.type !== "file") continue;
      const parent = ensureDirChain(destDir, e.parts.slice(0, -1));
      const path = join(parent, e.parts.at(-1));
      const start = dataStartOf(fd, e, dataLimit);
      const out = openSync(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
      try {
        await streamEntry(fd, start, e, out, Math.min(e.size, limits.maxFileBytes), totals, limits, options.onBytes, reader);
        fchmodSync(out, e.mode);
      } finally {
        closeSync(out);
      }
      files += 1;
    }

    // Links last: each one's folder and target are checked by real paths before it is written, and again after.
    let realTop;
    try {
      realTop = realpathSync.native(topPath);
    } catch {
      throw bad();
    }
    if (realTop !== topPath) throw bad();
    const made = [];
    for (const { entry, target } of links) {
      const parent = ensureDirChain(destDir, entry.parts.slice(0, -1));
      let realParent;
      try {
        realParent = realpathSync.native(parent);
      } catch {
        throw bad();
      }
      if (!isInsideOrEqual(realTop, realParent)) throw bad();
      const resolved = resolveRealTarget(realTop, realParent, target);
      if (!isStrictlyInside(realTop, resolved)) throw bad();
      const path = join(parent, entry.parts.at(-1));
      try {
        symlinkSync(target, path);
      } catch {
        throw bad();
      }
      if (!lstatSync(path).isSymbolicLink()) throw bad();
      made.push(path);
    }
    for (const path of made) {
      let real;
      try {
        real = realpathSync.native(path);
      } catch {
        throw bad();
      }
      if (!isStrictlyInside(realTop, real)) throw bad();
    }

    // Folder modes last (deepest first), so a read-only folder never blocks its own content.
    const dirs = [...dirModes.entries()].sort((a, b) => b[0].length - a[0].length);
    for (const [path, mode] of dirs) chmodSync(path, mode);
    return { files, dirs: dirs.length, links: made.length, bytes: totals.written };
  } catch (error) {
    if (created) {
      try {
        rmSync(topPath, { recursive: true, force: true });
      } catch {
        // reported by the caller's own clean-up of the whole work folder
      }
    }
    throw error instanceof UnzipError ? error : bad();
  } finally {
    // A stopped entry's read may still be running on the shared handle: it is waited for before the handle closes.
    await reader.drain();
    closeSync(fd);
  }
}
