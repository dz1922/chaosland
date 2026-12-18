import type { Decimal, Instant } from "@chaosland/kernel";

export const MAX_LINEAGE_DEPTH = 32;

export type FactKind = "holding" | "change" | "price" | "fundamental" | "capture" | "metric" | "derived" | "health";

export type FactDimension =
  | { readonly kind: "currency"; readonly currency: string }
  | { readonly kind: "shares" }
  | { readonly kind: "percent" }
  | { readonly kind: "ratio" }
  | { readonly kind: "count" }
  | { readonly kind: "method_threshold" }
  | { readonly kind: "other"; readonly unit: string };

export type DerivedConstantRef = {
  readonly name: string;
  readonly value: Decimal;
  readonly uri?: string;
};

export type FactLineage = {
  readonly kind: FactKind;
  readonly sourceTable?: string;
  readonly sourceIds?: Readonly<Record<string, string | number | null | readonly (string | number)[]>>;
  readonly holdingIds?: readonly string[];
  readonly captureIds?: readonly number[];
  readonly formula?: string;
  readonly inputFactIds?: readonly string[];
  readonly constants?: readonly DerivedConstantRef[];
  readonly note?: string;
};

export type StructuredDimensionExponents = Readonly<Record<string, number>>;

export type FactRecord = {
  readonly factId: string;
  readonly value: Decimal;
  readonly unit: string;
  readonly dimension: FactDimension;
  readonly dimensionExponents?: StructuredDimensionExponents;
  readonly precision: number;
  readonly sessionId: string;
  readonly turnId?: string | null;
  readonly turnIndex?: number | null;
  readonly turnSeq?: number | null;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly knownAt: Instant | null;
  readonly asOf?: Instant | null;
  readonly label?: string;
  readonly lineage: FactLineage;
};

export type RegisterFactInput = Omit<FactRecord, "factId" | "dimension"> & {
  readonly factId?: string;
  readonly dimension?: FactDimension;
};

export type FactLineageNode = {
  readonly factId: string;
  readonly value: Decimal;
  readonly unit: string;
  readonly dimension: FactDimension;
  readonly dimensionExponents?: StructuredDimensionExponents;
  readonly precision: number;
  readonly sessionId: string;
  readonly turnId?: string | null;
  readonly turnIndex?: number | null;
  readonly turnSeq?: number | null;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly knownAt: Instant | null;
  readonly asOf?: Instant | null;
  readonly label?: string;
  readonly lineage: FactLineage;
  readonly inputs: readonly FactLineageNode[];
};

const VALID_FACT_ID = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CURRENCY_UNIT_RE = /^([A-Z]{3})(?:_(?:K|M|MM|B|BN|T|TN|THOUSAND|MILLION|BILLION|TRILLION|PER_SHARE)|\/share)?$/;

export function inferDimensionFromUnit(unit: string): FactDimension {
  const trimmed = unit.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "shares" || lower === "share" || trimmed === "股") {
    return { kind: "shares" };
  }
  if (lower === "percent" || trimmed === "%" || lower === "pct") {
    return { kind: "percent" };
  }
  if (lower === "ratio" || lower === "multiple" || lower === "decimal") {
    return { kind: "ratio" };
  }
  if (lower === "count") {
    return { kind: "count" };
  }
  if (lower === "method_threshold") {
    return { kind: "method_threshold" };
  }
  const ccyMatch = CURRENCY_UNIT_RE.exec(trimmed);
  if (ccyMatch?.[1]) {
    return { kind: "currency", currency: ccyMatch[1] };
  }
  return { kind: "other", unit: trimmed };
}

function sanitizeSessionSlug(sessionId: string): string {
  const cleaned = sessionId
    .replace(/[^A-Za-z0-9]/g, "_")
    .replace(/^_+/, "")
    .slice(0, 16);
  return cleaned.length > 0 ? cleaned : "s";
}

export class SessionFactRegistry {
  private readonly byId = new Map<string, FactRecord>();
  private readonly bySession = new Map<string, FactRecord[]>();
  private readonly sessionCounters = new Map<string, number>();

  register(input: RegisterFactInput): FactRecord {
    const seq = (this.sessionCounters.get(input.sessionId) ?? 0) + 1;
    this.sessionCounters.set(input.sessionId, seq);

    let factId = input.factId;
    if (factId === undefined) {
      factId = `f_${sanitizeSessionSlug(input.sessionId)}_${seq}`;
      while (this.byId.has(factId)) {
        const nextSeq = (this.sessionCounters.get(input.sessionId) ?? seq) + 1;
        this.sessionCounters.set(input.sessionId, nextSeq);
        factId = `f_${sanitizeSessionSlug(input.sessionId)}_${nextSeq}`;
      }
    } else if (!VALID_FACT_ID.test(factId)) {
      throw new Error(`Invalid factId '${factId}': must match ${VALID_FACT_ID.source}`);
    } else if (this.byId.has(factId)) {
      throw new Error(`Duplicate factId '${factId}'`);
    }

    const record: FactRecord = {
      factId,
      value: input.value,
      unit: input.unit,
      dimension: input.dimension ?? inferDimensionFromUnit(input.unit),
      ...(input.dimensionExponents !== undefined ? { dimensionExponents: Object.freeze({ ...input.dimensionExponents }) } : {}),
      precision: input.precision,
      sessionId: input.sessionId,
      ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
      ...(input.turnIndex !== undefined ? { turnIndex: input.turnIndex } : {}),
      ...(input.turnSeq !== undefined ? { turnSeq: input.turnSeq } : {}),
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      knownAt: input.knownAt,
      ...(input.asOf !== undefined ? { asOf: input.asOf } : {}),
      ...(input.label !== undefined ? { label: input.label } : {}),
      lineage: input.lineage,
    };

    this.byId.set(factId, record);
    const list = this.bySession.get(input.sessionId) ?? [];
    list.push(record);
    this.bySession.set(input.sessionId, list);
    return record;
  }

  get(factId: string): FactRecord | undefined {
    return this.byId.get(factId);
  }

  getForSession(
    sessionId: string,
    factId: string,
    knownAt?: Instant | null,
    maxTurnIndex?: number | null,
    maxTurnSeq?: number | null,
  ): FactRecord | undefined {
    const record = this.byId.get(factId);
    if (!record || record.sessionId !== sessionId) return undefined;
    if (knownAt !== undefined && knownAt !== null) {
      if (record.knownAt === null || record.knownAt > knownAt) return undefined;
    }
    if (maxTurnIndex !== undefined && maxTurnIndex !== null) {
      if (record.turnIndex !== undefined && record.turnIndex !== null && record.turnIndex > maxTurnIndex) {
        return undefined;
      }
    }
    if (maxTurnSeq !== undefined && maxTurnSeq !== null) {
      if (record.turnSeq !== undefined && record.turnSeq !== null && record.turnSeq > maxTurnSeq) {
        return undefined;
      }
    }
    return record;
  }

  listBySession(sessionId: string): readonly FactRecord[] {
    return [...(this.bySession.get(sessionId) ?? [])];
  }

  getDerivationDepth(factId: string, sessionId?: string, maxDepth = MAX_LINEAGE_DEPTH): number {
    const root = sessionId !== undefined ? this.getForSession(sessionId, factId) : this.get(factId);
    if (!root) return 0;
    return this.computeDepth(root, sessionId, new Set<string>(), 0, maxDepth);
  }

  getLineageChain(
    factId: string,
    sessionId?: string,
    options?: {
      readonly knownAt?: Instant | null;
      readonly maxTurnIndex?: number | null;
      readonly maxTurnSeq?: number | null;
      readonly maxDepth?: number;
    },
  ): FactLineageNode | undefined {
    const knownAt = options?.knownAt;
    const maxTurnIndex = options?.maxTurnIndex;
    const maxTurnSeq = options?.maxTurnSeq;
    const maxDepth = Math.min(options?.maxDepth ?? MAX_LINEAGE_DEPTH, MAX_LINEAGE_DEPTH);
    const root =
      sessionId !== undefined ? this.getForSession(sessionId, factId, knownAt, maxTurnIndex, maxTurnSeq) : this.get(factId);
    if (!root) return undefined;
    if (knownAt !== undefined && knownAt !== null && (root.knownAt === null || root.knownAt > knownAt)) {
      return undefined;
    }
    if (
      maxTurnIndex !== undefined &&
      maxTurnIndex !== null &&
      root.turnIndex !== undefined &&
      root.turnIndex !== null &&
      root.turnIndex > maxTurnIndex
    ) {
      return undefined;
    }
    if (
      maxTurnSeq !== undefined &&
      maxTurnSeq !== null &&
      root.turnSeq !== undefined &&
      root.turnSeq !== null &&
      root.turnSeq > maxTurnSeq
    ) {
      return undefined;
    }
    return this.buildLineageNode(root, sessionId, knownAt, maxTurnIndex, maxTurnSeq, new Set<string>(), 0, maxDepth);
  }

  clearSession(sessionId: string): void {
    const records = this.bySession.get(sessionId);
    if (!records) return;
    for (const record of records) {
      this.byId.delete(record.factId);
    }
    this.bySession.delete(sessionId);
    this.sessionCounters.delete(sessionId);
  }

  private computeDepth(
    record: FactRecord,
    sessionId: string | undefined,
    visited: Set<string>,
    depth: number,
    maxDepth: number,
  ): number {
    if (depth > maxDepth) return depth;
    const nextVisited = new Set(visited);
    nextVisited.add(record.factId);
    let deepest = depth;
    for (const inputId of record.lineage.inputFactIds ?? []) {
      if (nextVisited.has(inputId)) continue;
      const inputRecord = sessionId !== undefined ? this.getForSession(sessionId, inputId) : this.get(inputId);
      if (inputRecord) {
        const childDepth = this.computeDepth(inputRecord, sessionId, nextVisited, depth + 1, maxDepth);
        if (childDepth > deepest) deepest = childDepth;
        if (deepest > maxDepth) return deepest;
      }
    }
    return deepest;
  }

  private buildLineageNode(
    record: FactRecord,
    sessionId: string | undefined,
    knownAt: Instant | null | undefined,
    maxTurnIndex: number | null | undefined,
    maxTurnSeq: number | null | undefined,
    visited: Set<string>,
    depth: number,
    maxDepth: number,
  ): FactLineageNode {
    if (depth > maxDepth) {
      throw new Error(`Lineage expansion exceeded maximum depth ${maxDepth}`);
    }
    const nextVisited = new Set(visited);
    nextVisited.add(record.factId);

    const inputs: FactLineageNode[] = [];
    for (const inputId of record.lineage.inputFactIds ?? []) {
      if (nextVisited.has(inputId)) continue;
      const inputRecord =
        sessionId !== undefined ? this.getForSession(sessionId, inputId, knownAt, maxTurnIndex, maxTurnSeq) : this.get(inputId);
      if (inputRecord) {
        if (knownAt !== undefined && knownAt !== null && (inputRecord.knownAt === null || inputRecord.knownAt > knownAt)) {
          continue;
        }
        if (
          maxTurnIndex !== undefined &&
          maxTurnIndex !== null &&
          inputRecord.turnIndex !== undefined &&
          inputRecord.turnIndex !== null &&
          inputRecord.turnIndex > maxTurnIndex
        ) {
          continue;
        }
        if (
          maxTurnSeq !== undefined &&
          maxTurnSeq !== null &&
          inputRecord.turnSeq !== undefined &&
          inputRecord.turnSeq !== null &&
          inputRecord.turnSeq > maxTurnSeq
        ) {
          continue;
        }
        inputs.push(
          this.buildLineageNode(inputRecord, sessionId, knownAt, maxTurnIndex, maxTurnSeq, nextVisited, depth + 1, maxDepth),
        );
      }
    }

    return {
      factId: record.factId,
      value: record.value,
      unit: record.unit,
      dimension: record.dimension,
      ...(record.dimensionExponents !== undefined ? { dimensionExponents: record.dimensionExponents } : {}),
      precision: record.precision,
      sessionId: record.sessionId,
      ...(record.turnId !== undefined ? { turnId: record.turnId } : {}),
      ...(record.turnIndex !== undefined ? { turnIndex: record.turnIndex } : {}),
      ...(record.turnSeq !== undefined ? { turnSeq: record.turnSeq } : {}),
      toolCallId: record.toolCallId,
      toolName: record.toolName,
      knownAt: record.knownAt,
      ...(record.asOf !== undefined ? { asOf: record.asOf } : {}),
      ...(record.label !== undefined ? { label: record.label } : {}),
      lineage: record.lineage,
      inputs,
    };
  }
}
