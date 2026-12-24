export function encodePng(width: number, height: number, rgba: Buffer): Buffer;
export function renderIcon(size: number): Buffer;
export function renderTrayIcon(size: number): Buffer;
export function buildIcns(workDir: string, outPath: string): { readonly png1024: Buffer };
