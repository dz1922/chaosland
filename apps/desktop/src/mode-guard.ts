import type { LedgerMode } from "./desktop-protocol.js";

// Ledger-mode guard for every write request coming from the window (P1-1).
//
// Main keeps the only authoritative `activeMode` plus a strictly increasing `activeModeEpoch` that changes on every
// switch between the 正式 and 演示 ledgers. A write must carry the mode and epoch the page was showing when the user
// acted; a page left over from before a switch (or a request that was still on its way) is refused instead of being
// silently applied to the other ledger. The renderer can never choose the ledger: `mode` is always stripped here
// and main forwards its own `activeMode`.

export const MODE_SWITCHED_MESSAGE = "账本模式刚刚切换，请刷新后再操作";

export type ActiveModeState = { readonly mode: LedgerMode; readonly epoch: number };

export class ModeSwitchedError extends Error {
  constructor() {
    super(MODE_SWITCHED_MESSAGE);
    this.name = "ModeSwitchedError";
  }
}

function isPlainParams(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype
  );
}

/**
 * Validates `{ expectedMode, modeEpoch }` against main's active state and returns the remaining params with every
 * routing key (`mode`, `expectedMode`, `modeEpoch`, `path`) removed. Throws `ModeSwitchedError` on any mismatch,
 * including a missing / malformed guard.
 */
export function checkWriteModeGuard(rawParams: unknown, active: ActiveModeState): Record<string, unknown> {
  if (rawParams !== undefined && !isPlainParams(rawParams)) throw new Error("请求内容格式不正确，请重新操作。");
  const params: Record<string, unknown> = { ...(rawParams ?? {}) };
  const expectedMode = params.expectedMode;
  const modeEpoch = params.modeEpoch;
  delete params.expectedMode;
  delete params.modeEpoch;
  delete params.mode;
  delete params.path;
  if (
    (expectedMode !== "live" && expectedMode !== "demo") ||
    typeof modeEpoch !== "number" ||
    !Number.isSafeInteger(modeEpoch) ||
    expectedMode !== active.mode ||
    modeEpoch !== active.epoch
  ) {
    throw new ModeSwitchedError();
  }
  return params;
}

/** Read requests: only strips the routing keys (reads always run on main's active ledger). */
export function stripReadRoutingKeys(rawParams: unknown): Record<string, unknown> {
  if (rawParams !== undefined && !isPlainParams(rawParams)) throw new Error("请求内容格式不正确，请重新操作。");
  const params: Record<string, unknown> = { ...(rawParams ?? {}) };
  delete params.expectedMode;
  delete params.modeEpoch;
  delete params.mode;
  delete params.path;
  return params;
}

// Dropped screenshots arrive as raw bytes (never as a file location). Only PNG / JPEG, at most 20 MB.
export const MAX_DROPPED_IMAGE_BYTES = 20 * 1024 * 1024;
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_MAGIC = [0xff, 0xd8, 0xff];

export function isPngOrJpeg(bytes: Uint8Array): boolean {
  const starts = (magic: readonly number[]) => magic.every((b, i) => bytes[i] === b);
  return starts(PNG_MAGIC) || starts(JPEG_MAGIC);
}

/** Validates a dropped image payload: `{ name, bytes: Uint8Array }`. Returns a defensive copy of the bytes. */
export function validateDroppedImage(payload: unknown): { readonly name: string; readonly bytes: Uint8Array } {
  const bad = () => new Error("只能导入 PNG 或 JPG 格式的截图（单张不超过 20MB）。");
  if (!isPlainParams(payload)) throw bad();
  const keys = Object.keys(payload);
  if (keys.some((k) => k !== "name" && k !== "bytes")) throw bad();
  const bytes = payload.bytes;
  if (!(bytes instanceof Uint8Array)) throw bad();
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_DROPPED_IMAGE_BYTES) throw bad();
  if (!isPngOrJpeg(bytes)) throw bad();
  const rawName = typeof payload.name === "string" ? payload.name : "";
  // Drop control characters and folder separators (the name is only a label; it is never used as a location).
  const name =
    Array.from(rawName)
      .filter((ch) => ch.charCodeAt(0) >= 0x20 && ch !== "/" && ch !== "\\")
      .join("")
      .slice(0, 80) || "拖入的截图";
  return { name, bytes: new Uint8Array(bytes) };
}
