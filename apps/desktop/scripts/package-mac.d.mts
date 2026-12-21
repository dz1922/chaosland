export type PackageOptions = {
  readonly out: string;
  readonly version: string | null;
  readonly skipDmg: boolean;
  readonly publish: string | null;
  readonly install: string | null;
};
export function parseArgs(argv: readonly string[]): PackageOptions;
export function checkLinks(root: string): string[];
