import { readFileSync } from "node:fs";
import { type MethodConstantDeclaration, READ_ONLY_MCP_TOOL_NAMES } from "@chaosland/ai";
import { type Decimal, parseDecimal } from "@chaosland/kernel";

/** Every method constant the Lynch engine reads. The manifest MUST declare exactly this set (§8-T). */
export const LYNCH_METHOD_CONSTANT_KEYS = [
  "mark_yes",
  "mark_partial",
  "mark_no",
  "block_a_item_count",
  "block_b_item_count",
  "block_k_item_count",
  "block_scale",
  "score_min",
  "score_max",
  "a1_nd_ebitda_yes_below",
  "a1_nd_ebitda_no_above",
  "b1_rev_growth_yes_min",
  "b1_rev_growth_partial_min",
  "b2_earn_growth_floor",
  "b3_return_yes_above",
  "b3_return_partial_min",
  "b4_cash_flow_floor",
  "c_fast_peg_bp1",
  "c_fast_score_bp1",
  "c_fast_peg_bp2",
  "c_fast_score_bp2",
  "c_fast_peg_bp3",
  "c_fast_score_bp3",
  "c_fast_peg_bp4",
  "c_fast_score_bp4",
  "c_fast_peg_bp5",
  "c_fast_score_bp5",
  "c_stalwart_scale",
  "c_band_cheap_score",
  "c_band_mid_score",
  "c_band_rich_score",
  "c_cyclical_pb_cheap",
  "c_cyclical_pb_mid",
  "c_cyclical_pb_rich",
  "c_cyclical_w_pb",
  "c_cyclical_w_cycle",
  "c_cyclical_cycle_pos_default",
  "c_asset_pnav_cheap",
  "c_asset_pnav_mid",
  "c_asset_pnav_rich",
  "c_slow_div_yield_cap",
  "c_slow_w_div",
  "c_slow_w_cover",
  "c_slow_cover_default",
  "c_turn_w_surv",
  "c_turn_w_ev",
  "c_turn_ev_cheap",
  "c_turn_ev_mid",
  "c_turn_ev_rich",
  "c_turn_ev_default",
  "c_missing_score",
  "w_fin_a",
  "w_fin_b",
  "w_fin_c",
  "w_comp_fin",
  "w_comp_k",
  "verdict_typical_min",
  "verdict_partial_strong_min",
  "verdict_neutral_min",
] as const;

export type LynchMethodConstantKey = (typeof LYNCH_METHOD_CONSTANT_KEYS)[number];

export type LynchMethodConstantUnit = "method_threshold" | "percent" | "count";

export type LynchMethodConstant = {
  readonly key: LynchMethodConstantKey;
  readonly uri: string;
  readonly value: Decimal;
  /** Literal as written in the manifest (e.g. "0.40", "8.0"); used for display so the report shows the method's own spelling. */
  readonly literal: string;
  readonly unit: LynchMethodConstantUnit;
  readonly description: string;
  readonly source: string;
};

export type LynchExtensionEntry = {
  readonly id: string;
  readonly kind: "prompt" | "native";
  readonly title: string;
};

export type LynchManifest = {
  readonly id: "lynch";
  readonly version: string;
  readonly builtin: boolean;
  readonly displayName: string;
  readonly description: string;
  readonly entries: readonly LynchExtensionEntry[];
  readonly grants: readonly string[];
  readonly constants: Readonly<Record<LynchMethodConstantKey, LynchMethodConstant>>;
};

export class LynchManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LynchManifestError";
  }
}

export const LYNCH_METHOD_URI_PREFIX = "method://lynch/";

export function lynchMethodUri(key: LynchMethodConstantKey): string {
  return `${LYNCH_METHOD_URI_PREFIX}${key}`;
}

/** Default on-disk location: `extensions/lynch/1.0.0/manifest.json` relative to the repository root (works from src/ and dist/). */
export const DEFAULT_LYNCH_MANIFEST_URL = new URL("../../../extensions/lynch/1.0.0/manifest.json", import.meta.url);

const KEY_SET: ReadonlySet<string> = new Set(LYNCH_METHOD_CONSTANT_KEYS);
const UNITS: ReadonlySet<string> = new Set(["method_threshold", "percent", "count"]);
const READ_ONLY_GRANTS: ReadonlySet<string> = new Set(READ_ONLY_MCP_TOOL_NAMES);
const KEY_RE = /^[a-z][a-z0-9_]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(obj: Record<string, unknown>, field: string, where: string): string {
  const value = obj[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new LynchManifestError(`${where}: 字段 ${field} 必须是非空字符串`);
  }
  return value;
}

/**
 * Validates a raw manifest object. Rejects: unknown/duplicate/missing constant keys, non-decimal values,
 * `page` entries (v1 loader refuses them), `native` entries on non-builtin extensions, and any grant
 * that is not a read-only MCP tool.
 */
export function parseLynchManifest(raw: unknown): LynchManifest {
  if (!isRecord(raw)) throw new LynchManifestError("清单必须是对象");
  const id = requireString(raw, "id", "manifest");
  if (id !== "lynch") throw new LynchManifestError(`清单 id 必须是 lynch，收到 ${id}`);
  const version = requireString(raw, "version", "manifest");
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new LynchManifestError(`版本号必须是精确语义版本，收到 ${version}`);
  const builtin = raw.builtin === true;
  const displayName = requireString(raw, "displayName", "manifest");
  const description = requireString(raw, "description", "manifest");

  const rawEntries = raw.entries;
  if (!Array.isArray(rawEntries) || rawEntries.length === 0) throw new LynchManifestError("entries 不能为空");
  const entries: LynchExtensionEntry[] = rawEntries.map((entry, i) => {
    if (!isRecord(entry)) throw new LynchManifestError(`entries[${i}] 必须是对象`);
    const kind = requireString(entry, "kind", `entries[${i}]`);
    if (kind === "page") throw new LynchManifestError("v1 加载器拒绝 page 类型入口");
    if (kind !== "prompt" && kind !== "native") throw new LynchManifestError(`未知入口类型 ${kind}`);
    if (kind === "native" && !builtin) throw new LynchManifestError("native 入口只允许内置扩展使用");
    return { id: requireString(entry, "id", `entries[${i}]`), kind, title: requireString(entry, "title", `entries[${i}]`) };
  });
  if (entries.length !== 1 || entries[0]?.id !== "advise") {
    throw new LynchManifestError("lynch 扩展只能有一个入口 advise");
  }

  const rawGrants = raw.grants;
  if (!Array.isArray(rawGrants)) throw new LynchManifestError("grants 必须是数组");
  const grants = rawGrants.map((g, i) => {
    if (typeof g !== "string") throw new LynchManifestError(`grants[${i}] 必须是字符串`);
    if (!READ_ONLY_GRANTS.has(g)) throw new LynchManifestError(`grants 只能写只读工具，${g} 不在只读工具集里`);
    return g;
  });

  const rawConstants = raw.methodConstants;
  if (!Array.isArray(rawConstants)) throw new LynchManifestError("methodConstants 必须是数组");
  const constants: Partial<Record<LynchMethodConstantKey, LynchMethodConstant>> = {};
  for (const [i, item] of rawConstants.entries()) {
    if (!isRecord(item)) throw new LynchManifestError(`methodConstants[${i}] 必须是对象`);
    const key = requireString(item, "key", `methodConstants[${i}]`);
    if (!KEY_RE.test(key) || !KEY_SET.has(key)) throw new LynchManifestError(`未知方法常量 ${key}`);
    const typedKey = key as LynchMethodConstantKey;
    if (constants[typedKey] !== undefined) throw new LynchManifestError(`方法常量 ${key} 重复声明`);
    const literal = requireString(item, "value", `methodConstants[${i}]`);
    const parsed = parseDecimal(literal);
    if (!parsed.ok) throw new LynchManifestError(`方法常量 ${key} 的值 ${literal} 不是十进制数`);
    const unit = requireString(item, "unit", `methodConstants[${i}]`);
    if (!UNITS.has(unit)) throw new LynchManifestError(`方法常量 ${key} 的单位 ${unit} 不受支持`);
    constants[typedKey] = {
      key: typedKey,
      uri: lynchMethodUri(typedKey),
      value: parsed.value,
      literal,
      unit: unit as LynchMethodConstantUnit,
      description: requireString(item, "description", `methodConstants[${i}]`),
      source: requireString(item, "source", `methodConstants[${i}]`),
    };
  }
  const missing = LYNCH_METHOD_CONSTANT_KEYS.filter((k) => constants[k] === undefined);
  if (missing.length > 0) throw new LynchManifestError(`清单缺少方法常量：${missing.join(", ")}`);

  return {
    id: "lynch",
    version,
    builtin,
    displayName,
    description,
    entries,
    grants,
    constants: constants as Record<LynchMethodConstantKey, LynchMethodConstant>,
  };
}

export function loadLynchManifest(location: URL | string = DEFAULT_LYNCH_MANIFEST_URL): LynchManifest {
  const text = readFileSync(location, "utf8");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new LynchManifestError("清单不是合法 JSON");
  }
  return parseLynchManifest(raw);
}

let cachedDefault: LynchManifest | null = null;

/** The bundled 1.0.0 manifest, loaded once. */
export function defaultLynchManifest(): LynchManifest {
  if (cachedDefault === null) cachedDefault = loadLynchManifest();
  return cachedDefault;
}

/** Converts manifest constants into `packages/ai` declarations accepted by `verifyNumericProvenance` / `calc`. */
export function toMethodConstantDeclarations(manifest: LynchManifest = defaultLynchManifest()): MethodConstantDeclaration[] {
  return LYNCH_METHOD_CONSTANT_KEYS.map((key) => {
    const c = manifest.constants[key];
    return { uri: c.uri, value: c.value, unit: c.unit, precision: 2, description: c.description };
  });
}
