export type UnzipLimits = {
  readonly maxEntries: number;
  readonly maxTotalBytes: number;
  readonly maxFileBytes: number;
  readonly maxLinkBytes: number;
  readonly maxCentralDirBytes: number;
  readonly maxNameBytes: number;
  readonly maxDepth: number;
};

export const UNZIP_LIMITS: UnzipLimits;

export class UnzipError extends Error {
  readonly code: string;
  constructor(code: string);
}

export type ZipEntryInfo = {
  readonly name: string;
  readonly parts: readonly string[];
  readonly type: "dir" | "file" | "link";
  readonly mode: number;
  readonly method: number;
  readonly crc: number;
  readonly compressedSize: number;
  readonly size: number;
  readonly localOffset: number;
};

export function crc32(data: Uint8Array, value?: number): number;
export function isStrictlyInside(root: string, target: string): boolean;
export function checkEntryName(
  name: unknown,
  options?: { readonly top?: string; readonly maxDepth?: number; readonly maxNameBytes?: number },
): string[];
export function checkLinkTarget(linkParts: readonly string[], target: unknown): string;
export function readCentralDirectory(
  fd: number,
  size: number,
  options?: { readonly top?: string; readonly limits?: Partial<UnzipLimits> },
): { readonly entries: readonly ZipEntryInfo[]; readonly declaredTotal: number; readonly dataLimit: number };
export function safeUnzip(
  zipPath: string,
  destDir: string,
  options?: {
    readonly top?: string;
    readonly limits?: Partial<UnzipLimits>;
    readonly onBytes?: (totalWritten: number) => void;
  },
): Promise<{ readonly files: number; readonly dirs: number; readonly links: number; readonly bytes: number }>;
