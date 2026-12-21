import type { ToolRunner } from "./mac-update-core.mjs";

export type PackagedAppVerdict = {
  readonly status: "PASS" | "PENDING" | "FAIL";
  readonly kind: "developer-id" | "ad-hoc" | "custom-identity" | "unknown" | null;
  readonly detail: string;
};
export function assessPackagedApp(
  appPath: string,
  options: { readonly run: ToolRunner; readonly exists?: (p: string) => boolean },
): Promise<PackagedAppVerdict>;
