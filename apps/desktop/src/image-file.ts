import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { extname, isAbsolute, join, parse, resolve, sep } from "node:path";

// Reading a screenshot the user picked in the system file dialog (P1-3).
//
// The main process reads the picture right when the dialog returns, through one opened handle, and from then on only
// the bytes travel (as an opaque token for the window). A location string is never accepted from the window and never
// forwarded to another process. The file is refused when:
// - any folder on the way, or the file itself, is a symbolic link (macOS's own /var, /tmp, /etc top-level links
//   are part of the system and resolved first);
// - the file has more than one name (a hard-link alias of a file that lives somewhere else);
// - the opened handle is not the very same regular file (device + inode) that was checked, or its real location
//   differs from the chosen one;
// - after reading, the handle changed (size, change time, second name) or the chosen location no longer leads to the
//   very same file through plain folders (modified or swapped while being read);
// - it is not a PNG / JPEG of 1 byte … 20 MB.

export const MAX_IMAGE_FILE_BYTES = 20 * 1024 * 1024;
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_MAGIC = [0xff, 0xd8, 0xff];
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg"]);
const SYSTEM_TOP_LEVEL_LINKS: ReadonlySet<string> = new Set(["/var", "/tmp", "/etc"]);

export class ImageFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImageFileError";
  }
}

export function looksLikePngOrJpeg(bytes: Uint8Array): boolean {
  const starts = (magic: readonly number[]) => magic.every((b, i) => bytes[i] === b);
  return starts(PNG_MAGIC) || starts(JPEG_MAGIC);
}

/** Every folder from the file system root down to `dirPath` must be a real folder, never a link. */
export function assertNoLinkComponents(dirPath: string): void {
  const root = parse(dirPath).root;
  const parts = dirPath
    .slice(root.length)
    .split(sep)
    .filter((p) => p.length > 0);
  let current = root;
  for (let i = 0; i < parts.length; i += 1) {
    current = join(current, parts[i] as string);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(current);
    } catch {
      throw new ImageFileError("找不到这张截图，可能已被移动或删除");
    }
    if (st.isSymbolicLink()) {
      if (i === 0 && SYSTEM_TOP_LEVEL_LINKS.has(current)) continue;
      throw new ImageFileError("请直接选择截图图片文件，不要选择指向别处的快捷方式");
    }
    if (!st.isDirectory()) throw new ImageFileError("截图文件位置不正确");
  }
}

/** The location with macOS's own top-level system links resolved (e.g. /var/… → /private/var/…). */
function systemResolved(filePath: string): string {
  const root = parse(filePath).root;
  const first = filePath.slice(root.length).split(sep)[0] ?? "";
  const top = join(root, first);
  if (!SYSTEM_TOP_LEVEL_LINKS.has(top)) return filePath;
  try {
    return join(realpathSync(top), filePath.slice(top.length));
  } catch {
    return filePath;
  }
}

function sameFile(a: { dev: number; ino: number }, b: { dev: number; ino: number }): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/** Reads a picked picture through one opened handle, refusing every kind of alias (see the header). */
export function readImageFileNoFollow(filePath: string): Uint8Array {
  if (typeof filePath !== "string" || !isAbsolute(filePath) || filePath.includes("\u0000")) {
    throw new ImageFileError("截图文件位置不正确");
  }
  if (resolve(filePath) !== filePath) throw new ImageFileError("截图文件位置不正确");
  if (!IMAGE_EXTENSIONS.has(extname(filePath).toLowerCase())) throw new ImageFileError("只支持 PNG 或 JPG 格式的截图");
  assertNoLinkComponents(parse(filePath).dir);
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(filePath);
  } catch {
    throw new ImageFileError("找不到这张截图，可能已被移动或删除");
  }
  if (st.isSymbolicLink() || !st.isFile()) throw new ImageFileError("请直接选择截图图片文件，不要选择指向别处的快捷方式");
  if (st.nlink !== 1) throw new ImageFileError("这张截图同时存在于别的位置（文件别名），请先复制一份普通图片再选择");
  if (st.size === 0 || st.size > MAX_IMAGE_FILE_BYTES) throw new ImageFileError("截图文件为空或超过 20 MB");
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new ImageFileError("请直接选择截图图片文件，不要选择指向别处的快捷方式");
  }
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.dev !== st.dev || fst.ino !== st.ino) {
      throw new ImageFileError("截图文件在读取时被替换了，请重新选择");
    }
    if (fst.nlink !== 1) throw new ImageFileError("这张截图同时存在于别的位置（文件别名），请先复制一份普通图片再选择");
    if (fst.size === 0 || fst.size > MAX_IMAGE_FILE_BYTES) throw new ImageFileError("截图文件为空或超过 20 MB");
    let real: string;
    try {
      real = realpathSync(filePath);
    } catch {
      throw new ImageFileError("找不到这张截图，可能已被移动或删除");
    }
    if (real !== systemResolved(filePath)) throw new ImageFileError("请直接选择截图图片文件，不要选择指向别处的快捷方式");
    const buf = Buffer.alloc(fst.size);
    let off = 0;
    while (off < buf.length) {
      const n = readSync(fd, buf, off, buf.length - off, off);
      if (n <= 0) break;
      off += n;
    }
    // Nothing more than what was measured (a file that grew while being read is refused).
    if (off !== fst.size || readSync(fd, Buffer.alloc(1), 0, 1, off) !== 0) {
      throw new ImageFileError("截图文件在读取时被修改了，请重新选择");
    }
    // After reading: the opened handle must still be the same single-name file, unchanged (same size and change
    // time), and the chosen location must still lead to exactly that file through plain folders.
    const after = fstatSync(fd);
    if (!sameFile(fst, after) || after.size !== fst.size || after.mtimeMs !== fst.mtimeMs || after.nlink !== 1) {
      throw new ImageFileError("截图文件在读取时被修改了，请重新选择");
    }
    assertNoLinkComponents(parse(filePath).dir);
    let live: ReturnType<typeof lstatSync>;
    try {
      live = lstatSync(filePath);
    } catch {
      throw new ImageFileError("截图文件在读取时被移动了，请重新选择");
    }
    if (live.isSymbolicLink() || !live.isFile() || !sameFile(live, fst) || live.nlink !== 1) {
      throw new ImageFileError("截图文件在读取时被替换了，请重新选择");
    }
    let realAfter: string;
    try {
      realAfter = realpathSync(filePath);
    } catch {
      throw new ImageFileError("截图文件在读取时被移动了，请重新选择");
    }
    if (realAfter !== real) throw new ImageFileError("截图文件在读取时被替换了，请重新选择");
    const bytes = new Uint8Array(buf.subarray(0, off));
    if (bytes.byteLength === 0) throw new ImageFileError("截图文件为空或超过 20 MB");
    if (!looksLikePngOrJpeg(bytes)) throw new ImageFileError("这个文件不是有效的 PNG 或 JPG 图片");
    return bytes;
  } finally {
    closeSync(fd);
  }
}
