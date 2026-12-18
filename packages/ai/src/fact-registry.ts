import type { Decimal, Instant } from "@chaosland/kernel";

export type FactKind = "holding" | "change" | "price" | "fundamental" | "capture" | "metric" | "derived" | "health";

export type FactLineage = {
  readonly kind: FactKind;
  readonly sourceTable?: string;
  readonly sourceIds?: Readonly<Record<string, string | number | null>>;
  readonly formula?: string;
  readonly inputFactIds?: readonly string[];
  readonly note?: string;
};

export type FactRecord = {
  readonly factId: string;
  readonly value: Decimal;
  readonly unit: string;
  readonly precision: number;
  readonly sessionId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly knownAt: Instant | null;
  readonly asOf?: Instant | null;
  readonly label?: string;
  readonly lineage: FactLineage;
};

export type RegisterFactInput = Omit<FactRecord, "factId"> & {
  readonly factId?: string;
};

export type FactLineageNode = {
  readonly factId: string;
  readonly value: Decimal;
  readonly unit: string;
  readonly precision: number;
  readonly sessionId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly knownAt: Instant | null;
  readonly asOf?: Instant | null;
  readonly label?: string;
  readonly lineage: FactLineage;
  readonly inputs: readonly FactLineageNode[];
};

const VALID_FACT_ID = /^[A-Za-z_][A-Za-z0-9_]*$/;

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
      precision: input.precision,
      sessionId: input.sessionId,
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

  getForSession(sessionId: string, factId: string): FactRecord | undefined {
    const record = this.byId.get(factId);
    if (!record || record.sessionId !== sessionId) return undefined;
    return record;
  }

  listBySession(sessionId: string): readonly FactRecord[] {
    return [...(this.bySession.get(sessionId) ?? [])];
  }

  getLineageChain(factId: string, sessionId?: string): FactLineageNode | undefined {
    const root = sessionId !== undefined ? this.getForSession(sessionId, factId) : this.get(factId);
    if (!root) return undefined;
    return this.buildLineageNode(root, sessionId, new Set<string>());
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

  private buildLineageNode(record: FactRecord, sessionId: string | undefined, visited: Set<string>): FactLineageNode {
    const nextVisited = new Set(visited);
    nextVisited.add(record.factId);

    const inputs: FactLineageNode[] = [];
    for (const inputId of record.lineage.inputFactIds ?? []) {
      if (nextVisited.has(inputId)) continue;
      const inputRecord = sessionId !== undefined ? this.getForSession(sessionId, inputId) : this.get(inputId);
      if (inputRecord) {
        inputs.push(this.buildLineageNode(inputRecord, sessionId, nextVisited));
      }
    }

    return {
      factId: record.factId,
      value: record.value,
      unit: record.unit,
      precision: record.precision,
      sessionId: record.sessionId,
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
