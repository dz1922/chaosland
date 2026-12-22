import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { addDecimal, type Currency, type Decimal, type Instant, parseCurrency, parseInstant } from "@chaosland/kernel";
import {
  diffHoldings,
  holdingsAt,
  openLedgerReader,
  resolveHiddenAccountsAt,
  type ViewKey,
  type ViewPolicy,
} from "@chaosland/ledger";
import {
  type McpHttpServer,
  type McpServerOptions,
  type McpToolCallContext,
  type McpToolCallResult,
  type McpToolDefinition,
  startMcpServer,
} from "@chaosland/mcp";
import { CalcError, evaluateSafeCalc } from "./calc.js";
import { SessionFactRegistry } from "./fact-registry.js";
import { computeInstrumentMetrics } from "./metrics.js";
import type { MethodConstantDeclaration } from "./provenance-verifier.js";
import { TurnCoordinator } from "./turn-coordinator.js";

export const READ_ONLY_MCP_TOOL_NAMES = [
  "holdings_get",
  "holdings_changes",
  "accounts_list",
  "instrument_search",
  "prices_history",
  "fundamentals_get",
  "captures_get",
  "reports_get",
  "data_health",
  "lineage",
  "draft_get",
  "draft_propose_patch",
  "metrics_get",
  "calc",
] as const;

export const READONLY_MCP_TOOL_NAMES = READ_ONLY_MCP_TOOL_NAMES;

export type ReadOnlyMcpToolName = (typeof READ_ONLY_MCP_TOOL_NAMES)[number];

export type StoredReportVersion = {
  readonly createdAt: Instant;
  readonly updatedAt?: Instant;
  readonly knownAt: Instant;
  readonly ingestedAt?: Instant;
  readonly title: string;
  readonly summary: string;
};

export type StoredReportSummary = {
  readonly reportId: string;
  readonly expert: string;
  readonly title: string;
  readonly createdAt: Instant;
  readonly updatedAt?: Instant;
  readonly knownAt: Instant;
  readonly ingestedAt?: Instant;
  readonly summary: string;
  readonly versions?: readonly StoredReportVersion[];
};

export type DraftLineItem = {
  readonly lineNo: number;
  readonly market: string;
  readonly rawName: string;
  readonly candidateSymbol: string | null;
  readonly qty: string | null;
  readonly price: string | null;
  readonly marketValue: string | null;
  readonly currency: string | null;
  readonly status: "pending" | "confirmed" | "warning";
};

export type ScreenshotDraftVersion = {
  readonly recordedAt: Instant;
  readonly updatedAt?: Instant;
  readonly status: "editing" | "confirmed" | "discarded";
  readonly lines: readonly DraftLineItem[];
};

export type ScreenshotDraftRecord = {
  readonly draftId: string;
  readonly accountId: number;
  readonly createdAt: Instant;
  readonly updatedAt?: Instant;
  readonly status: "editing" | "confirmed" | "discarded";
  readonly lines: readonly DraftLineItem[];
  readonly versions?: readonly ScreenshotDraftVersion[];
};

export type ReadOnlyReportStore = {
  listReports(filter: {
    readonly reportId?: string;
    readonly expert?: string;
    readonly knownAt: Instant;
    readonly limit: number;
  }): readonly StoredReportSummary[];
};

export type ReadOnlyDraftStore = {
  getDraft(draftId: string, knownAt?: Instant): ScreenshotDraftRecord | undefined;
};

export type ReadOnlyMcpToolsetOptions = {
  readonly db: DatabaseSync;
  readonly registry?: SessionFactRegistry;
  readonly reportStore?: ReadOnlyReportStore;
  readonly draftStore?: ReadOnlyDraftStore;
  readonly declaredMethodConstants?: ReadonlyMap<string, MethodConstantDeclaration> | readonly MethodConstantDeclaration[];
  readonly defaultDayTz?: string;
  readonly defaultDisplayCurrency?: Currency;
  readonly onToolCall?: (event: {
    readonly sessionId: string;
    readonly turnId: string | null;
    readonly toolCallId: string;
    readonly toolName: string;
    readonly knownAt: Instant | null;
    readonly factIds: readonly string[];
    readonly isError: boolean;
    readonly errorCode?: string;
  }) => void;
};

const SENTINEL_RECORDED_AT = "0000-01-01T00:00:00.000Z";

const PATCHABLE_DRAFT_FIELDS = new Set<keyof DraftLineItem>([
  "market",
  "rawName",
  "candidateSymbol",
  "qty",
  "price",
  "marketValue",
  "currency",
]);

function assertReadOnlyDatabase(db: DatabaseSync): void {
  const row = db.prepare("PRAGMA query_only").get() as { query_only?: number } | undefined;
  if (row?.query_only !== 1) {
    throw new Error("Read-only MCP toolset requires a SQLite reader opened with mode=ro and PRAGMA query_only = ON");
  }
}

function jsonOk(payload: unknown): McpToolCallResult {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

function jsonErr(code: string, message: string, details?: unknown): McpToolCallResult {
  return {
    isError: true,
    content: [
      { type: "text", text: JSON.stringify({ error: { code, message, ...(details !== undefined ? { details } : {}) } }) },
    ],
  };
}

function extractErrorCodeFromResult(result: McpToolCallResult): string | undefined {
  if (!result.isError) return undefined;
  const text = result.content[0]?.text;
  if (!text) return undefined;
  try {
    const parsed = JSON.parse(text) as { error?: { code?: unknown } };
    return typeof parsed.error?.code === "string" ? parsed.error.code : undefined;
  } catch {
    return undefined;
  }
}

function parseOptionalInstant(value: unknown, field: string): Instant | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") {
    throw new Error(`${field} must be an ISO Instant string`);
  }
  const parsed = parseInstant(value);
  if (!parsed.ok) {
    throw new Error(`${field} must be a valid Instant (YYYY-MM-DDTHH:MM:SS.sssZ)`);
  }
  return parsed.value;
}

function resolveCutoffFromDate(dateStr: string | undefined, knownAt: Instant): Instant {
  if (dateStr !== undefined && dateStr.trim().length > 0) {
    const trimmed = dateStr.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      return `${trimmed}T23:59:59.999Z` as Instant;
    }
    const parsed = parseInstant(trimmed);
    if (parsed.ok) return parsed.value;
    throw new Error(`Invalid date '${dateStr}': expected YYYY-MM-DD or ISO Instant`);
  }
  return knownAt;
}

function resolveCurrency(raw: unknown, fallback: Currency): Currency {
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (typeof raw !== "string") throw new Error("displayCurrency must be a string");
  const parsed = parseCurrency(raw);
  if (!parsed.ok) throw new Error(`Invalid currency '${raw}'`);
  return parsed.value;
}

function resolveLimit(raw: unknown, fallback: number, max = 500): number {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1 || raw > max) {
    throw new Error(`limit must be an integer in [1, ${max}]`);
  }
  return raw;
}

function buildViewKey(
  db: DatabaseSync,
  cutoff: Instant,
  knownAt: Instant,
  display: Currency,
  dayTz: string,
  mode: "day" | "now",
  includeHidden: boolean,
): ViewKey {
  const hidden = includeHidden ? [] : resolveHiddenAccountsAt(db, knownAt);
  const policy: ViewPolicy = {
    staleRule: "market-calendar",
    manualMaxAgeDays: 7,
    captureMaxAgeHours: 36,
    hidden,
    display,
    dayTz,
  };
  return { cutoff, knownAt, mode, policy };
}

function resolveContextKnownAt(context: McpToolCallContext): Instant | null {
  if (context.knownAt === null) return null;
  const parsed = parseInstant(context.knownAt);
  if (!parsed.ok) {
    throw new Error(`Session knownAt '${context.knownAt}' is not a valid Instant`);
  }
  return parsed.value;
}

function resolveReportAtKnownAt(report: StoredReportSummary, knownAt: Instant): StoredReportSummary | null {
  if (report.createdAt > knownAt) return null;
  if (report.ingestedAt !== undefined && report.ingestedAt > knownAt) return null;
  if (report.versions && report.versions.length > 0) {
    const eligible = report.versions
      .filter(
        (v) =>
          v.createdAt <= knownAt &&
          v.knownAt <= knownAt &&
          (v.updatedAt === undefined || v.updatedAt <= knownAt) &&
          (v.ingestedAt === undefined || v.ingestedAt <= knownAt),
      )
      .sort((a, b) => (a.updatedAt ?? a.createdAt).localeCompare(b.updatedAt ?? b.createdAt));
    const latest = eligible[eligible.length - 1];
    if (!latest) return null;
    return {
      reportId: report.reportId,
      expert: report.expert,
      title: latest.title,
      createdAt: report.createdAt,
      ...(latest.updatedAt !== undefined ? { updatedAt: latest.updatedAt } : {}),
      knownAt: latest.knownAt,
      ...(latest.ingestedAt !== undefined ? { ingestedAt: latest.ingestedAt } : {}),
      summary: latest.summary,
    };
  }
  if (report.knownAt > knownAt) return null;
  if (report.updatedAt !== undefined && report.updatedAt > knownAt) {
    return null;
  }
  return {
    reportId: report.reportId,
    expert: report.expert,
    title: report.title,
    createdAt: report.createdAt,
    ...(report.updatedAt !== undefined ? { updatedAt: report.updatedAt } : {}),
    knownAt: report.knownAt,
    ...(report.ingestedAt !== undefined ? { ingestedAt: report.ingestedAt } : {}),
    summary: report.summary,
  };
}

function resolveDraftAtKnownAt(draft: ScreenshotDraftRecord | undefined, knownAt: Instant): ScreenshotDraftRecord | undefined {
  if (!draft) return undefined;
  if (draft.createdAt > knownAt) return undefined;
  if (draft.versions && draft.versions.length > 0) {
    const eligible = draft.versions
      .filter((v) => v.recordedAt <= knownAt && (v.updatedAt === undefined || v.updatedAt <= knownAt))
      .sort((a, b) => (a.updatedAt ?? a.recordedAt).localeCompare(b.updatedAt ?? b.recordedAt));
    const latest = eligible[eligible.length - 1];
    if (!latest) return undefined;
    return {
      draftId: draft.draftId,
      accountId: draft.accountId,
      createdAt: draft.createdAt,
      ...(latest.updatedAt !== undefined ? { updatedAt: latest.updatedAt } : { updatedAt: latest.recordedAt }),
      status: latest.status,
      lines: latest.lines,
    };
  }
  if (draft.updatedAt !== undefined && draft.updatedAt > knownAt) {
    return undefined;
  }
  return {
    draftId: draft.draftId,
    accountId: draft.accountId,
    createdAt: draft.createdAt,
    ...(draft.updatedAt !== undefined ? { updatedAt: draft.updatedAt } : {}),
    status: draft.status,
    lines: draft.lines,
  };
}

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

type BusinessToolHandlerResult = {
  readonly result: McpToolCallResult;
  readonly factIds?: readonly string[];
};

export function createReadOnlyMcpTools(options: ReadOnlyMcpToolsetOptions): {
  readonly tools: readonly McpToolDefinition[];
  readonly registry: SessionFactRegistry;
} {
  assertReadOnlyDatabase(options.db);
  const { db } = options;
  const registry = options.registry ?? new SessionFactRegistry();
  const defaultDayTz = options.defaultDayTz ?? "UTC";
  const defaultDisplayCurrency = options.defaultDisplayCurrency ?? ("USD" as Currency);

  const emitAudit = (
    context: McpToolCallContext,
    toolName: string,
    knownAt: Instant | null,
    factIds: readonly string[],
    isError: boolean,
    errorCode?: string,
  ) => {
    options.onToolCall?.({
      sessionId: context.sessionId,
      turnId: context.turnId,
      toolCallId: context.toolCallId,
      toolName,
      knownAt,
      factIds,
      isError,
      ...(errorCode !== undefined ? { errorCode } : {}),
    });
  };

  const turnMetaFromContext = (context: McpToolCallContext) => ({
    turnId: context.turnId,
    ...(context.turnIndex !== undefined ? { turnIndex: context.turnIndex } : {}),
    ...(context.turnSeq !== undefined ? { turnSeq: context.turnSeq } : {}),
  });

  /**
   * Enforces Blocker 2 (strict active turnId + knownAt bound via setSessionTurn) and
   * Important 5 (audits both success and error calls) uniformly across all 14 read-only business tools.
   */
  const makeBusinessTool = (
    spec: Omit<McpToolDefinition, "handler" | "annotations"> & {
      readonly handler: (
        args: Record<string, unknown>,
        context: McpToolCallContext,
        knownAt: Instant,
      ) => BusinessToolHandlerResult;
    },
  ): McpToolDefinition => ({
    name: spec.name,
    description: spec.description,
    ...(spec.inputSchema !== undefined ? { inputSchema: spec.inputSchema } : {}),
    annotations: READ_ONLY_ANNOTATIONS,
    handler: (args, context) => {
      const knownAt = resolveContextKnownAt(context);
      const hasActiveTurn = typeof context.turnId === "string" && context.turnId.trim().length > 0;
      if (!hasActiveTurn || knownAt === null) {
        emitAudit(context, spec.name, null, [], true, "turn-not-active");
        return jsonErr(
          "turn-not-active",
          `Cannot call '${spec.name}' without an active turn (turnId + knownAt); call beginTurn / setSessionTurn first`,
        );
      }

      try {
        const { result, factIds = [] } = spec.handler(args, context, knownAt);
        const isError = result.isError === true;
        const errorCode = extractErrorCodeFromResult(result);
        emitAudit(context, spec.name, knownAt, factIds, isError, errorCode);
        return result;
      } catch (err) {
        const errorCode = err instanceof CalcError ? err.code : "tool_error";
        const message = err instanceof Error ? err.message : String(err);
        emitAudit(context, spec.name, knownAt, [], true, errorCode);
        return jsonErr(errorCode, message);
      }
    },
  });

  const tools: McpToolDefinition[] = [
    // 1. holdings_get
    makeBusinessTool({
      name: "holdings_get",
      description: "Read consolidated holdings at the session knownAt timestamp with per-field provenance factIds.",
      inputSchema: {
        type: "object",
        properties: {
          date: { type: "string", description: "Optional YYYY-MM-DD date or ISO Instant" },
          displayCurrency: { type: "string", description: "Display currency code, default USD" },
          dayTz: { type: "string", description: "IANA timezone, default UTC" },
          mode: { type: "string", enum: ["day", "now"] },
          includeHidden: { type: "boolean" },
        },
        additionalProperties: false,
      },
      handler: (args, context, knownAt) => {
        const cutoff = resolveCutoffFromDate(typeof args.date === "string" ? args.date : undefined, knownAt);
        const display = resolveCurrency(args.displayCurrency, defaultDisplayCurrency);
        const dayTz = typeof args.dayTz === "string" && args.dayTz.length > 0 ? args.dayTz : defaultDayTz;
        const mode = args.mode === "now" ? "now" : "day";
        const includeHidden = args.includeHidden === true;

        const view = holdingsAt(db, buildViewKey(db, cutoff, knownAt, display, dayTz, mode, includeHidden));
        const producedFactIds: string[] = [];

        const allHoldingIds: string[] = [];
        const allCaptureIdsSet = new Set<number>();
        const rowUsdFactIds: string[] = [];
        const rowDisplayFactIds: string[] = [];

        const holdings = view.holdings.map((h) => {
          const rowHoldingIds = h.lines.map((line) => `${line.accountId}:${line.captureId}:${line.lineNo}`);
          const rowCaptureIds = Array.from(new Set(h.lines.map((line) => line.captureId)));
          for (const hid of rowHoldingIds) allHoldingIds.push(hid);
          for (const cid of rowCaptureIds) allCaptureIdsSet.add(cid);

          const latestLineAsOf =
            h.lines.length > 0 ? (h.lines.map((l) => l.captureAsOf).sort()[h.lines.length - 1] ?? cutoff) : cutoff;

          const sourceIds = {
            instrument_id: h.instrumentId,
            capture_ids: rowCaptureIds,
            holding_ids: rowHoldingIds,
          };

          const isCash = h.instrumentClass === "cash";
          const qtyUnit = isCash && h.currency ? h.currency : "shares";
          const qtyPrecision = isCash ? 2 : 4;

          const qtyFact = registry.register({
            value: h.qty,
            unit: qtyUnit,
            precision: qtyPrecision,
            sessionId: context.sessionId,
            ...turnMetaFromContext(context),
            toolCallId: context.toolCallId,
            toolName: "holdings_get",
            knownAt,
            asOf: latestLineAsOf,
            label: `${h.symbol ?? "unbound"} ${isCash ? "cash balance" : "qty"}`,
            lineage: {
              kind: "holding",
              sourceTable: "position_line",
              sourceIds,
              holdingIds: rowHoldingIds,
              captureIds: rowCaptureIds,
            },
          });
          producedFactIds.push(qtyFact.factId);

          let missingReason: "no-fx" | "no-price" | "unbound-alias" | null = null;
          let localCcy: Currency | null = null;
          let localSum: Decimal | null = null;
          let uniformLocalCcy = true;
          let latestLocalUnitPrice: { readonly amount: Decimal; readonly currency: Currency } | null = null;

          for (const line of h.lines) {
            const v = line.valuation;
            if (v.kind === "unpriced") {
              if (missingReason === null) missingReason = v.why;
              if (v.localValue) {
                if (localCcy === null) {
                  localCcy = v.localValue.currency;
                  localSum = v.localValue.amount;
                } else if (localCcy === v.localValue.currency && localSum !== null) {
                  localSum = addDecimal(localSum, v.localValue.amount);
                } else {
                  uniformLocalCcy = false;
                }
              }
              if (!isCash && v.localUnitPrice) {
                latestLocalUnitPrice = v.localUnitPrice;
              }
            } else if (v.kind === "quoted") {
              if (localCcy === null) {
                localCcy = v.localValue.currency;
                localSum = v.localValue.amount;
              } else if (localCcy === v.localValue.currency && localSum !== null) {
                localSum = addDecimal(localSum, v.localValue.amount);
              } else {
                uniformLocalCcy = false;
              }
              if (!isCash && v.price !== "cash-par") {
                latestLocalUnitPrice = v.price.price;
              }
            } else if (v.kind === "reported") {
              if (localCcy === null) {
                localCcy = v.localValue.currency;
                localSum = v.localValue.amount;
              } else if (localCcy === v.localValue.currency && localSum !== null) {
                localSum = addDecimal(localSum, v.localValue.amount);
              } else {
                uniformLocalCcy = false;
              }
            }
          }

          const localUnitPriceFact = latestLocalUnitPrice
            ? registry.register({
                value: latestLocalUnitPrice.amount,
                unit: latestLocalUnitPrice.currency,
                precision: 4,
                sessionId: context.sessionId,
                ...turnMetaFromContext(context),
                toolCallId: context.toolCallId,
                toolName: "holdings_get",
                knownAt,
                asOf: cutoff,
                label: `${h.symbol ?? "unbound"} local unit price`,
                lineage: {
                  kind: "holding",
                  sourceTable: "position_line",
                  sourceIds,
                  holdingIds: rowHoldingIds,
                  captureIds: rowCaptureIds,
                },
              })
            : null;
          if (localUnitPriceFact) producedFactIds.push(localUnitPriceFact.factId);

          const localValueFact =
            uniformLocalCcy && localCcy !== null && localSum !== null
              ? registry.register({
                  value: localSum,
                  unit: localCcy,
                  precision: 2,
                  sessionId: context.sessionId,
                  ...turnMetaFromContext(context),
                  toolCallId: context.toolCallId,
                  toolName: "holdings_get",
                  knownAt,
                  asOf: cutoff,
                  label: `${h.symbol ?? "unbound"} local value`,
                  lineage: {
                    kind: "holding",
                    sourceTable: "position_line",
                    sourceIds,
                    holdingIds: rowHoldingIds,
                    captureIds: rowCaptureIds,
                  },
                })
              : null;
          if (localValueFact) producedFactIds.push(localValueFact.factId);

          const usdFact = h.usd
            ? registry.register({
                value: h.usd,
                unit: "USD",
                precision: 2,
                sessionId: context.sessionId,
                ...turnMetaFromContext(context),
                toolCallId: context.toolCallId,
                toolName: "holdings_get",
                knownAt,
                asOf: cutoff,
                label: `${h.symbol ?? "unbound"} USD value`,
                lineage: {
                  kind: "holding",
                  sourceTable: "position_line",
                  sourceIds,
                  holdingIds: rowHoldingIds,
                  captureIds: rowCaptureIds,
                },
              })
            : null;
          if (usdFact) {
            producedFactIds.push(usdFact.factId);
            rowUsdFactIds.push(usdFact.factId);
          }

          const displayFact = h.display
            ? registry.register({
                value: h.display.amount,
                unit: h.display.currency,
                precision: 2,
                sessionId: context.sessionId,
                ...turnMetaFromContext(context),
                toolCallId: context.toolCallId,
                toolName: "holdings_get",
                knownAt,
                asOf: cutoff,
                label: `${h.symbol ?? "unbound"} display value`,
                lineage: {
                  kind: "holding",
                  sourceTable: "position_line",
                  sourceIds,
                  holdingIds: rowHoldingIds,
                  captureIds: rowCaptureIds,
                },
              })
            : null;
          if (displayFact) {
            producedFactIds.push(displayFact.factId);
            rowDisplayFactIds.push(displayFact.factId);
          }

          return {
            instrumentId: h.instrumentId,
            instrumentClass: h.instrumentClass,
            symbol: h.symbol,
            name: h.name,
            market: h.market,
            currency: h.currency,
            incomplete: h.incomplete,
            missingReason,
            accounts: h.accounts,
            holdingIds: rowHoldingIds,
            captureIds: rowCaptureIds,
            qty: { value: qtyFact.value, unit: qtyFact.unit, factId: qtyFact.factId },
            localUnitPrice: localUnitPriceFact
              ? { value: localUnitPriceFact.value, currency: localUnitPriceFact.unit, factId: localUnitPriceFact.factId }
              : null,
            localValue: localValueFact
              ? { value: localValueFact.value, currency: localValueFact.unit, factId: localValueFact.factId }
              : null,
            usd: usdFact ? { value: usdFact.value, currency: "USD", factId: usdFact.factId } : null,
            display: displayFact ? { value: displayFact.value, currency: displayFact.unit, factId: displayFact.factId } : null,
          };
        });

        const allCaptureIds = Array.from(allCaptureIdsSet).sort((a, b) => a - b);

        const totalUsdFact = registry.register({
          value: view.total.usd,
          unit: "USD",
          precision: 2,
          sessionId: context.sessionId,
          ...turnMetaFromContext(context),
          toolCallId: context.toolCallId,
          toolName: "holdings_get",
          knownAt,
          asOf: cutoff,
          label: "Portfolio total (USD)",
          lineage: {
            kind: "holding",
            sourceTable: "position_line",
            sourceIds: {
              capture_ids: allCaptureIds,
              holding_ids: allHoldingIds,
            },
            holdingIds: allHoldingIds,
            captureIds: allCaptureIds,
            inputFactIds: rowUsdFactIds,
            note: `holdingsAt(${cutoff})`,
          },
        });
        producedFactIds.push(totalUsdFact.factId);

        const totalDisplayFact = view.total.display
          ? registry.register({
              value: view.total.display.amount,
              unit: view.total.display.currency,
              precision: 2,
              sessionId: context.sessionId,
              ...turnMetaFromContext(context),
              toolCallId: context.toolCallId,
              toolName: "holdings_get",
              knownAt,
              asOf: cutoff,
              label: `Portfolio total (${view.total.display.currency})`,
              lineage: {
                kind: "holding",
                sourceTable: "position_line",
                sourceIds: {
                  capture_ids: allCaptureIds,
                  holding_ids: allHoldingIds,
                },
                holdingIds: allHoldingIds,
                captureIds: allCaptureIds,
                inputFactIds: rowDisplayFactIds,
                note: `holdingsAt(${cutoff})`,
              },
            })
          : null;
        if (totalDisplayFact) producedFactIds.push(totalDisplayFact.factId);

        const enrichedGaps = view.gaps.map((g) => {
          if (g.kind !== "missing-fx") return g;
          const affectedInstrumentIds = view.holdings
            .filter((h) =>
              h.lines.some(
                (l) =>
                  l.valuation.kind === "unpriced" &&
                  l.valuation.why === "no-fx" &&
                  (l.valuation.localValue?.currency === g.currency || h.currency === g.currency) &&
                  (g.reason === "cash-to-usd"
                    ? h.instrumentClass === "cash"
                    : g.reason === "position-to-usd"
                      ? h.instrumentClass !== "cash"
                      : true),
              ),
            )
            .map((h) => h.instrumentId)
            .filter((id): id is number => id !== null);
          return { ...g, affectedInstrumentIds };
        });

        return {
          factIds: producedFactIds,
          result: jsonOk({
            knownAt,
            cutoff,
            displayCurrency: display,
            incomplete: view.incomplete,
            gapCount: enrichedGaps.length,
            total: {
              usd: { value: totalUsdFact.value, currency: "USD", factId: totalUsdFact.factId },
              display: totalDisplayFact
                ? { value: totalDisplayFact.value, currency: totalDisplayFact.unit, factId: totalDisplayFact.factId }
                : null,
            },
            holdings,
            gaps: enrichedGaps,
          }),
        };
      },
    }),

    // 2. holdings_changes
    makeBusinessTool({
      name: "holdings_changes",
      description: "Read daily/period holding change decomposition with §8-F largest-remainder display rounding and factIds.",
      inputSchema: {
        type: "object",
        required: ["fromDate", "toDate"],
        properties: {
          fromDate: { type: "string" },
          toDate: { type: "string" },
          displayCurrency: { type: "string" },
          dayTz: { type: "string" },
          displayScale: { type: "integer" },
        },
        additionalProperties: false,
      },
      handler: (args, context, knownAt) => {
        if (typeof args.fromDate !== "string" || typeof args.toDate !== "string") {
          return { result: jsonErr("invalid_args", "fromDate and toDate are required strings") };
        }
        const fromCutoff = resolveCutoffFromDate(args.fromDate, knownAt);
        const toCutoff = resolveCutoffFromDate(args.toDate, knownAt);
        const display = resolveCurrency(args.displayCurrency, defaultDisplayCurrency);
        const dayTz = typeof args.dayTz === "string" && args.dayTz.length > 0 ? args.dayTz : defaultDayTz;
        const displayScale = typeof args.displayScale === "number" ? args.displayScale : 2;

        const before = holdingsAt(db, buildViewKey(db, fromCutoff, knownAt, display, dayTz, "day", false));
        const after = holdingsAt(db, buildViewKey(db, toCutoff, knownAt, display, dayTz, "day", false));
        const diff = diffHoldings(before, after, { displayScale });

        const captureIds = Array.from(
          new Set([
            ...before.holdings.flatMap((h) => h.lines.map((l) => l.captureId)),
            ...after.holdings.flatMap((h) => h.lines.map((l) => l.captureId)),
          ]),
        ).sort((a, b) => a - b);

        const producedFactIds: string[] = [];

        const usdDeltaFact = registry.register({
          value: diff.total.usdDelta,
          unit: "USD",
          precision: displayScale,
          sessionId: context.sessionId,
          ...turnMetaFromContext(context),
          toolCallId: context.toolCallId,
          toolName: "holdings_changes",
          knownAt,
          label: "Total USD change",
          lineage: {
            kind: "change",
            captureIds,
            note: `diffHoldings(${fromCutoff} -> ${toCutoff})`,
          },
        });
        producedFactIds.push(usdDeltaFact.factId);

        const displayDeltaFact = diff.total.displayDelta
          ? registry.register({
              value: diff.total.displayDelta.amount,
              unit: diff.total.displayDelta.currency,
              precision: displayScale,
              sessionId: context.sessionId,
              ...turnMetaFromContext(context),
              toolCallId: context.toolCallId,
              toolName: "holdings_changes",
              knownAt,
              label: `Total ${diff.total.displayDelta.currency} change`,
              lineage: {
                kind: "change",
                captureIds,
                note: `diffHoldings(${fromCutoff} -> ${toCutoff})`,
              },
            })
          : null;
        if (displayDeltaFact) producedFactIds.push(displayDeltaFact.factId);

        const changes = diff.changes.map((change, idx) => {
          const roundedUsd = diff.rounded.usd.rows[idx];
          const roundedDisplay = diff.rounded.display?.rows[idx] ?? null;

          const usdFact = registry.register({
            value: roundedUsd ?? change.usdEffect,
            unit: "USD",
            precision: displayScale,
            sessionId: context.sessionId,
            ...turnMetaFromContext(context),
            toolCallId: context.toolCallId,
            toolName: "holdings_changes",
            knownAt,
            label: `change[${idx}] (${change.reason}) USD`,
            lineage: { kind: "change", captureIds, note: `reason=${change.reason}` },
          });
          producedFactIds.push(usdFact.factId);

          const dispFact =
            roundedDisplay !== null
              ? registry.register({
                  value: roundedDisplay.amount,
                  unit: roundedDisplay.currency,
                  precision: displayScale,
                  sessionId: context.sessionId,
                  ...turnMetaFromContext(context),
                  toolCallId: context.toolCallId,
                  toolName: "holdings_changes",
                  knownAt,
                  label: `change[${idx}] (${change.reason}) ${roundedDisplay.currency}`,
                  lineage: { kind: "change", captureIds, note: `reason=${change.reason}` },
                })
              : null;
          if (dispFact) producedFactIds.push(dispFact.factId);

          return {
            reason: change.reason,
            usdEffect: { exact: change.usdEffect, rounded: usdFact.value, factId: usdFact.factId },
            displayEffect: dispFact
              ? {
                  exact: change.displayEffect?.amount ?? null,
                  rounded: dispFact.value,
                  currency: dispFact.unit,
                  factId: dispFact.factId,
                }
              : null,
          };
        });

        return {
          factIds: producedFactIds,
          result: jsonOk({
            knownAt,
            fromCutoff,
            toCutoff,
            displayCurrency: display,
            total: {
              usdDelta: {
                exact: diff.total.usdDelta,
                rounded: diff.rounded.usd.totalDelta,
                factId: usdDeltaFact.factId,
              },
              displayDelta: displayDeltaFact
                ? {
                    exact: diff.total.displayDelta?.amount ?? null,
                    rounded: diff.rounded.display?.totalDelta.amount ?? null,
                    currency: displayDeltaFact.unit,
                    factId: displayDeltaFact.factId,
                  }
                : null,
            },
            changes,
          }),
        };
      },
    }),

    // 3. accounts_list (strict knownAt visibility & historical label; blocks future-backfilled accounts)
    makeBusinessTool({
      name: "accounts_list",
      description: "List accounts visible at the session knownAt timestamp.",
      inputSchema: {
        type: "object",
        properties: { includeHidden: { type: "boolean" } },
        additionalProperties: false,
      },
      handler: (args, _context, knownAt) => {
        const includeHidden = args.includeHidden === true;
        const hiddenSet = new Set(resolveHiddenAccountsAt(db, knownAt));
        const rows = db
          .prepare(
            `SELECT a.id, a.source_kind, a.connector_id, a.created_at,
                    (SELECT h.label FROM account_label_history h
                     WHERE h.account_id = a.id AND h.recorded_at <= ?
                     ORDER BY h.recorded_at DESC, h.rowid DESC LIMIT 1) AS hist_label,
                    a.label AS fallback_label,
                    (SELECT COUNT(*) FROM capture c
                     WHERE c.account_id = a.id AND c.recorded_at <= ?) AS capture_count,
                    (SELECT MAX(c.as_of) FROM capture c
                     WHERE c.account_id = a.id AND c.recorded_at <= ?) AS latest_capture_as_of
             FROM account a
             WHERE a.created_at <= ?
               AND (
                 EXISTS (SELECT 1 FROM account_label_history h WHERE h.account_id = a.id AND h.recorded_at <= ?)
                 OR EXISTS (SELECT 1 FROM capture c WHERE c.account_id = a.id AND c.recorded_at <= ?)
               )
             ORDER BY a.id ASC`,
          )
          .all(knownAt, knownAt, knownAt, knownAt, knownAt, knownAt) as Array<{
          readonly id: number;
          readonly source_kind: string;
          readonly connector_id: number | null;
          readonly created_at: Instant;
          readonly hist_label: string | null;
          readonly fallback_label: string;
          readonly capture_count: number;
          readonly latest_capture_as_of: Instant | null;
        }>;

        const accounts = rows
          .filter((row) => includeHidden || !hiddenSet.has(row.id))
          .map((row) => ({
            id: row.id,
            label: row.hist_label ?? row.fallback_label,
            sourceKind: row.source_kind,
            connectorId: row.connector_id,
            hidden: hiddenSet.has(row.id),
            createdAt: row.created_at,
            captureCountAtKnownAt: Number(row.capture_count ?? 0),
            latestCaptureAsOf: row.latest_capture_as_of,
          }));

        return { result: jsonOk({ knownAt, accounts }) };
      },
    }),

    // 4. instrument_search (strict knownAt existence, historical name match, latest effective alias_binding only)
    makeBusinessTool({
      name: "instrument_search",
      description: "Search instruments visible at the session knownAt timestamp by symbol, historical name, or active alias.",
      inputSchema: {
        type: "object",
        required: ["query"],
        properties: {
          query: { type: "string" },
          market: { type: "string", enum: ["US", "HK", "CN", "CRYPTO", "OTHER"] },
          class: { type: "string", enum: ["equity", "etf", "fund", "crypto", "cash", "other"] },
          limit: { type: "integer" },
        },
        additionalProperties: false,
      },
      handler: (args, _context, knownAt) => {
        const query = typeof args.query === "string" ? args.query.trim() : "";
        const limit = resolveLimit(args.limit, 50, 200);
        const market = typeof args.market === "string" ? args.market : null;
        const instrumentClass = typeof args.class === "string" ? args.class : null;
        const likePattern = `%${query}%`;

        const rows = db
          .prepare(
            `WITH visible_instruments AS (
               SELECT i.id, i.class, i.symbol, i.venue, i.market, i.currency,
                      (SELECT h.name FROM instrument_name_history h
                       WHERE h.instrument_id = i.id AND h.recorded_at <= ?
                       ORDER BY h.recorded_at DESC, h.rowid DESC LIMIT 1) AS hist_name
               FROM instrument i
               WHERE (
                 EXISTS (
                   SELECT 1 FROM instrument_name_history h
                   WHERE h.instrument_id = i.id
                     AND h.recorded_at > ?
                     AND h.recorded_at <= ?
                 )
                 OR EXISTS (
                   SELECT 1 FROM alias_binding ab
                   WHERE ab.instrument_id = i.id AND ab.recorded_at <= ?
                 )
                 OR EXISTS (
                   SELECT 1 FROM position_line pl
                   JOIN capture cap ON cap.id = pl.capture_id
                   WHERE cap.recorded_at <= ?
                     AND (
                       SELECT ab2.instrument_id FROM alias_binding ab2
                       WHERE ab2.alias_id = pl.alias_id AND ab2.recorded_at <= ?
                       ORDER BY ab2.recorded_at DESC LIMIT 1
                     ) = i.id
                 )
                 OR EXISTS (SELECT 1 FROM price_point p WHERE p.instrument_id = i.id AND p.recorded_at <= ?)
                 OR EXISTS (SELECT 1 FROM fundamental_point f WHERE f.instrument_id = i.id AND f.recorded_at <= ?)
                 OR EXISTS (SELECT 1 FROM corporate_action c WHERE c.instrument_id = i.id AND c.recorded_at <= ?)
               )
             )
             SELECT v.id, v.class, v.symbol, v.venue, v.market, v.currency, v.hist_name AS name
             FROM visible_instruments v
             WHERE (? IS NULL OR v.market = ?)
               AND (? IS NULL OR v.class = ?)
               AND (
                 ? = ''
                 OR v.symbol LIKE ? COLLATE NOCASE
                 OR COALESCE(v.hist_name, '') LIKE ? COLLATE NOCASE
                 OR EXISTS (
                   SELECT 1 FROM alias a
                   WHERE (a.raw_key LIKE ? COLLATE NOCASE OR COALESCE(a.raw_name, '') LIKE ? COLLATE NOCASE)
                     AND (
                       SELECT ab.instrument_id
                       FROM alias_binding ab
                       WHERE ab.alias_id = a.id AND ab.recorded_at <= ?
                       ORDER BY ab.recorded_at DESC
                       LIMIT 1
                     ) = v.id
                 )
               )
             ORDER BY v.id ASC
             LIMIT ?`,
          )
          .all(
            knownAt,
            SENTINEL_RECORDED_AT,
            knownAt,
            knownAt,
            knownAt,
            knownAt,
            knownAt,
            knownAt,
            knownAt,
            market,
            market,
            instrumentClass,
            instrumentClass,
            query,
            likePattern,
            likePattern,
            likePattern,
            likePattern,
            knownAt,
            limit,
          );

        return { result: jsonOk({ knownAt, instruments: rows }) };
      },
    }),

    // 5. prices_history
    makeBusinessTool({
      name: "prices_history",
      description: "Read bitemporal price history for an instrument with provenance factIds.",
      inputSchema: {
        type: "object",
        required: ["instrumentId"],
        properties: {
          instrumentId: { type: "integer" },
          from: { type: "string" },
          to: { type: "string" },
          limit: { type: "integer" },
        },
        additionalProperties: false,
      },
      handler: (args, context, knownAt) => {
        if (typeof args.instrumentId !== "number" || !Number.isSafeInteger(args.instrumentId)) {
          return { result: jsonErr("invalid_args", "instrumentId must be an integer") };
        }
        const fromInstant = parseOptionalInstant(args.from, "from");
        const toInstant = parseOptionalInstant(args.to, "to");
        const limit = resolveLimit(args.limit, 100, 500);

        const rows = db
          .prepare(
            `SELECT instrument_id, as_of, connector_id, recorded_at, price_amount, price_ccy
             FROM price_point
             WHERE instrument_id = ?
               AND recorded_at <= ?
               AND (? IS NULL OR as_of >= ?)
               AND (? IS NULL OR as_of <= ?)
             ORDER BY as_of DESC, connector_id ASC, recorded_at DESC`,
          )
          .all(args.instrumentId, knownAt, fromInstant, fromInstant, toInstant, toInstant) as Array<{
          readonly instrument_id: number;
          readonly as_of: Instant;
          readonly connector_id: number;
          readonly recorded_at: Instant;
          readonly price_amount: Decimal;
          readonly price_ccy: string;
        }>;

        const deduped: typeof rows = [];
        const seen = new Set<string>();
        for (const row of rows) {
          const key = `${row.as_of}|${row.connector_id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          deduped.push(row);
          if (deduped.length >= limit) break;
        }

        const producedFactIds: string[] = [];
        const prices = deduped.map((row) => {
          const fact = registry.register({
            value: row.price_amount,
            unit: row.price_ccy,
            precision: 2,
            sessionId: context.sessionId,
            ...turnMetaFromContext(context),
            toolCallId: context.toolCallId,
            toolName: "prices_history",
            knownAt,
            asOf: row.as_of,
            lineage: {
              kind: "price",
              sourceTable: "price_point",
              sourceIds: {
                instrument_id: row.instrument_id,
                as_of: row.as_of,
                connector_id: row.connector_id,
                recorded_at: row.recorded_at,
              },
            },
          });
          producedFactIds.push(fact.factId);
          return {
            asOf: row.as_of,
            connectorId: row.connector_id,
            recordedAt: row.recorded_at,
            price: row.price_amount,
            currency: row.price_ccy,
            factId: fact.factId,
          };
        });

        return { factIds: producedFactIds, result: jsonOk({ knownAt, instrumentId: args.instrumentId, prices }) };
      },
    }),

    // 6. fundamentals_get
    makeBusinessTool({
      name: "fundamentals_get",
      description: "Read bitemporal fundamental data points for an instrument with provenance factIds.",
      inputSchema: {
        type: "object",
        required: ["instrumentId"],
        properties: {
          instrumentId: { type: "integer" },
          metrics: { type: "array", items: { type: "string" } },
          period: { type: "string" },
          limit: { type: "integer" },
        },
        additionalProperties: false,
      },
      handler: (args, context, knownAt) => {
        if (typeof args.instrumentId !== "number" || !Number.isSafeInteger(args.instrumentId)) {
          return { result: jsonErr("invalid_args", "instrumentId must be an integer") };
        }
        const period = typeof args.period === "string" && args.period.length > 0 ? args.period : null;
        const metricsFilter = Array.isArray(args.metrics)
          ? new Set(args.metrics.filter((m): m is string => typeof m === "string"))
          : null;
        const limit = resolveLimit(args.limit, 100, 500);

        const rows = db
          .prepare(
            `SELECT instrument_id, metric, period, period_end, as_of, connector_id, recorded_at, value, unit
             FROM fundamental_point
             WHERE instrument_id = ?
               AND recorded_at <= ?
               AND (? IS NULL OR period = ?)
             ORDER BY metric ASC, period_end DESC, as_of DESC, recorded_at DESC`,
          )
          .all(args.instrumentId, knownAt, period, period) as Array<{
          readonly instrument_id: number;
          readonly metric: string;
          readonly period: string;
          readonly period_end: Instant;
          readonly as_of: Instant;
          readonly connector_id: number;
          readonly recorded_at: Instant;
          readonly value: Decimal;
          readonly unit: string;
        }>;

        const deduped: typeof rows = [];
        const seen = new Set<string>();
        for (const row of rows) {
          if (metricsFilter && !metricsFilter.has(row.metric)) continue;
          const key = `${row.metric}|${row.period}|${row.as_of}|${row.connector_id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          deduped.push(row);
          if (deduped.length >= limit) break;
        }

        const producedFactIds: string[] = [];
        const points = deduped.map((row) => {
          const fact = registry.register({
            value: row.value,
            unit: row.unit,
            precision: row.unit === "percent" || row.unit === "%" ? 2 : 4,
            sessionId: context.sessionId,
            ...turnMetaFromContext(context),
            toolCallId: context.toolCallId,
            toolName: "fundamentals_get",
            knownAt,
            asOf: row.as_of,
            label: row.metric,
            lineage: {
              kind: "fundamental",
              sourceTable: "fundamental_point",
              sourceIds: {
                instrument_id: row.instrument_id,
                metric: row.metric,
                period: row.period,
                as_of: row.as_of,
                connector_id: row.connector_id,
                recorded_at: row.recorded_at,
              },
            },
          });
          producedFactIds.push(fact.factId);
          return {
            metric: row.metric,
            period: row.period,
            periodEnd: row.period_end,
            asOf: row.as_of,
            connectorId: row.connector_id,
            recordedAt: row.recorded_at,
            value: row.value,
            unit: row.unit,
            factId: fact.factId,
          };
        });

        return { factIds: producedFactIds, result: jsonOk({ knownAt, instrumentId: args.instrumentId, points }) };
      },
    }),

    // 7. captures_get
    makeBusinessTool({
      name: "captures_get",
      description: "Read account capture records visible at the session knownAt timestamp.",
      inputSchema: {
        type: "object",
        properties: {
          accountId: { type: "integer" },
          from: { type: "string" },
          to: { type: "string" },
          status: { type: "string", enum: ["ok", "partial", "failed"] },
          limit: { type: "integer" },
        },
        additionalProperties: false,
      },
      handler: (args, context, knownAt) => {
        const accountId = typeof args.accountId === "number" && Number.isSafeInteger(args.accountId) ? args.accountId : null;
        const fromInstant = parseOptionalInstant(args.from, "from");
        const toInstant = parseOptionalInstant(args.to, "to");
        const status = args.status === "ok" || args.status === "partial" || args.status === "failed" ? args.status : null;
        const limit = resolveLimit(args.limit, 50, 200);

        const rows = db
          .prepare(
            `SELECT id, account_id, as_of, recorded_at, slot, source_as_of, origin_kind, run_id, draft_id, supersedes,
                    status, line_count, waiver_count, reported_total_amount, reported_total_ccy
             FROM capture
             WHERE recorded_at <= ?
               AND (? IS NULL OR account_id = ?)
               AND (? IS NULL OR as_of >= ?)
               AND (? IS NULL OR as_of <= ?)
               AND (? IS NULL OR status = ?)
             ORDER BY as_of DESC, recorded_at DESC
             LIMIT ?`,
          )
          .all(knownAt, accountId, accountId, fromInstant, fromInstant, toInstant, toInstant, status, status, limit) as Array<{
          readonly id: number;
          readonly account_id: number;
          readonly as_of: Instant;
          readonly recorded_at: Instant;
          readonly slot: string | null;
          readonly source_as_of: Instant | null;
          readonly origin_kind: string;
          readonly run_id: number | null;
          readonly draft_id: string | null;
          readonly supersedes: number | null;
          readonly status: string;
          readonly line_count: number;
          readonly waiver_count: number;
          readonly reported_total_amount: Decimal | null;
          readonly reported_total_ccy: string | null;
        }>;

        const producedFactIds: string[] = [];
        const captures = rows.map((row) => {
          const totalFact =
            row.reported_total_amount !== null && row.reported_total_ccy !== null
              ? registry.register({
                  value: row.reported_total_amount,
                  unit: row.reported_total_ccy,
                  precision: 2,
                  sessionId: context.sessionId,
                  ...turnMetaFromContext(context),
                  toolCallId: context.toolCallId,
                  toolName: "captures_get",
                  knownAt,
                  asOf: row.as_of,
                  lineage: {
                    kind: "capture",
                    sourceTable: "capture",
                    sourceIds: { capture_id: row.id },
                    captureIds: [row.id],
                  },
                })
              : null;
          if (totalFact) producedFactIds.push(totalFact.factId);

          return {
            id: row.id,
            accountId: row.account_id,
            asOf: row.as_of,
            recordedAt: row.recorded_at,
            slot: row.slot,
            sourceAsOf: row.source_as_of,
            originKind: row.origin_kind,
            status: row.status,
            lineCount: row.line_count,
            reportedTotal: totalFact ? { amount: totalFact.value, currency: totalFact.unit, factId: totalFact.factId } : null,
          };
        });

        return { factIds: producedFactIds, result: jsonOk({ knownAt, captures }) };
      },
    }),

    // 8. reports_get (strict <= knownAt filtering on createdAt/updatedAt/versions)
    makeBusinessTool({
      name: "reports_get",
      description: "Read saved analysis reports visible at the session knownAt timestamp.",
      inputSchema: {
        type: "object",
        properties: {
          reportId: { type: "string" },
          expert: { type: "string" },
          limit: { type: "integer" },
        },
        additionalProperties: false,
      },
      handler: (args, _context, knownAt) => {
        const limit = resolveLimit(args.limit, 20, 100);
        const rawReports = options.reportStore
          ? options.reportStore.listReports({
              ...(typeof args.reportId === "string" ? { reportId: args.reportId } : {}),
              ...(typeof args.expert === "string" ? { expert: args.expert } : {}),
              knownAt,
              limit,
            })
          : [];

        const reports: StoredReportSummary[] = [];
        for (const item of rawReports) {
          if (typeof args.reportId === "string" && item.reportId !== args.reportId) continue;
          if (typeof args.expert === "string" && item.expert !== args.expert) continue;
          const visible = resolveReportAtKnownAt(item, knownAt);
          if (visible) {
            reports.push(visible);
            if (reports.length >= limit) break;
          }
        }
        return { result: jsonOk({ knownAt, reports }) };
      },
    }),

    // 9. data_health
    makeBusinessTool({
      name: "data_health",
      description: "Inspect ledger completeness, staleness gaps, and recent price fetch failures at session knownAt.",
      inputSchema: {
        type: "object",
        properties: {
          date: { type: "string" },
          displayCurrency: { type: "string" },
          dayTz: { type: "string" },
        },
        additionalProperties: false,
      },
      handler: (args, context, knownAt) => {
        const cutoff = resolveCutoffFromDate(typeof args.date === "string" ? args.date : undefined, knownAt);
        const display = resolveCurrency(args.displayCurrency, defaultDisplayCurrency);
        const dayTz = typeof args.dayTz === "string" && args.dayTz.length > 0 ? args.dayTz : defaultDayTz;

        const view = holdingsAt(db, buildViewKey(db, cutoff, knownAt, display, dayTz, "day", false));
        const failedFetches = db
          .prepare(
            `SELECT id, connector_id, at, recorded_at, error_json, wanted_json
             FROM price_fetch
             WHERE status = 'failed' AND recorded_at <= ?
             ORDER BY at DESC
             LIMIT 20`,
          )
          .all(knownAt);

        const gapCountFact = registry.register({
          value: String(view.gaps.length) as Decimal,
          unit: "count",
          precision: 0,
          sessionId: context.sessionId,
          ...turnMetaFromContext(context),
          toolCallId: context.toolCallId,
          toolName: "data_health",
          knownAt,
          label: "Active gap count",
          lineage: { kind: "health", note: `holdingsAt(${cutoff})` },
        });

        return {
          factIds: [gapCountFact.factId],
          result: jsonOk({
            knownAt,
            cutoff,
            incomplete: view.incomplete,
            gapCount: { value: gapCountFact.value, factId: gapCountFact.factId },
            gaps: view.gaps,
            recentFailedPriceFetches: failedFetches,
          }),
        };
      },
    }),

    // 10. lineage (strict session isolation + knownAt <= currentTurn.knownAt, zero cross-session leak)
    makeBusinessTool({
      name: "lineage",
      description:
        "Return full ledger provenance lineage chain for a factId produced in the current session at or before knownAt.",
      inputSchema: {
        type: "object",
        required: ["factId"],
        properties: { factId: { type: "string" } },
        additionalProperties: false,
      },
      handler: (args, context, knownAt) => {
        if (typeof args.factId !== "string" || args.factId.trim().length === 0) {
          return { result: jsonErr("invalid_args", "factId must be a non-empty string") };
        }
        const record = registry.getForSession(context.sessionId, args.factId);
        if (!record) {
          return {
            result: jsonErr("unknown_fact", `Fact '${args.factId}' does not exist or is not visible in this session`),
          };
        }
        if (record.knownAt === null || record.knownAt > knownAt) {
          return {
            result: jsonErr("future_fact", `Fact '${args.factId}' is not visible at current turn knownAt`),
          };
        }
        if (
          context.turnIndex !== undefined &&
          record.turnIndex !== undefined &&
          record.turnIndex !== null &&
          record.turnIndex > context.turnIndex
        ) {
          return {
            result: jsonErr("future_fact", `Fact '${args.factId}' belongs to a later turn`),
          };
        }
        if (
          context.turnSeq !== undefined &&
          record.turnSeq !== undefined &&
          record.turnSeq !== null &&
          record.turnSeq > context.turnSeq
        ) {
          return {
            result: jsonErr("future_fact", `Fact '${args.factId}' belongs to a later turn`),
          };
        }
        if (record.turnId !== undefined && record.turnId !== null && record.turnId !== context.turnId) {
          const provenEarlier =
            typeof record.turnSeq === "number" && typeof context.turnSeq === "number" && record.turnSeq < context.turnSeq;
          if (!provenEarlier) {
            return {
              result: jsonErr("future_fact", `Fact '${args.factId}' belongs to a different or later turn`),
            };
          }
        }
        const chain = registry.getLineageChain(args.factId, context.sessionId, {
          knownAt,
          ...(context.turnIndex !== undefined ? { maxTurnIndex: context.turnIndex } : {}),
          ...(context.turnSeq !== undefined ? { maxTurnSeq: context.turnSeq } : {}),
        });
        if (!chain) {
          return {
            result: jsonErr("unknown_fact", `Fact '${args.factId}' does not exist or is not visible in this session`),
          };
        }
        return { result: jsonOk({ lineage: chain }) };
      },
    }),

    // 11. draft_get (strict <= knownAt visibility on createdAt/updatedAt/versions)
    makeBusinessTool({
      name: "draft_get",
      description: "Read a screenshot import draft visible at the session knownAt without mutating any state.",
      inputSchema: {
        type: "object",
        required: ["draftId"],
        properties: { draftId: { type: "string" } },
        additionalProperties: false,
      },
      handler: (args, _context, knownAt) => {
        if (typeof args.draftId !== "string" || args.draftId.trim().length === 0) {
          return { result: jsonErr("invalid_args", "draftId must be a non-empty string") };
        }
        const rawDraft = options.draftStore?.getDraft(args.draftId, knownAt);
        const draft = resolveDraftAtKnownAt(rawDraft, knownAt);
        if (!draft) {
          return { result: jsonErr("not_found", `Draft '${args.draftId}' not found`) };
        }
        return { result: jsonOk({ knownAt, draft }) };
      },
    }),

    // 12. draft_propose_patch (validates <= knownAt visibility & preconditions ONLY; never writes)
    makeBusinessTool({
      name: "draft_propose_patch",
      description:
        "Validate preconditions and propose a targeted patch for a screenshot draft line visible at knownAt. Never writes to the ledger or mutates the draft.",
      inputSchema: {
        type: "object",
        required: ["draftId", "lineNo", "field", "expectedOldValue", "proposedNewValue"],
        properties: {
          draftId: { type: "string" },
          lineNo: { type: "integer" },
          field: { type: "string" },
          expectedOldValue: { type: ["string", "null"] },
          proposedNewValue: { type: ["string", "null"] },
          reason: { type: "string" },
        },
        additionalProperties: false,
      },
      handler: (args, _context, knownAt) => {
        if (
          typeof args.draftId !== "string" ||
          typeof args.lineNo !== "number" ||
          !Number.isSafeInteger(args.lineNo) ||
          typeof args.field !== "string"
        ) {
          return { result: jsonErr("invalid_args", "draftId, integer lineNo, and field are required") };
        }
        if (!PATCHABLE_DRAFT_FIELDS.has(args.field as keyof DraftLineItem)) {
          return { result: jsonErr("invalid_field", `Field '${args.field}' cannot be patched`) };
        }
        const expectedOldValue =
          args.expectedOldValue === null || typeof args.expectedOldValue === "string" ? args.expectedOldValue : undefined;
        const proposedNewValue =
          args.proposedNewValue === null || typeof args.proposedNewValue === "string" ? args.proposedNewValue : undefined;
        if (expectedOldValue === undefined || proposedNewValue === undefined) {
          return { result: jsonErr("invalid_args", "expectedOldValue and proposedNewValue must be string or null") };
        }

        const rawDraft = options.draftStore?.getDraft(args.draftId, knownAt);
        const draft = resolveDraftAtKnownAt(rawDraft, knownAt);
        if (!draft) {
          return { result: jsonErr("not_found", `Draft '${args.draftId}' not found`) };
        }
        if (draft.status !== "editing") {
          return { result: jsonErr("draft_not_editable", `Draft '${args.draftId}' is in status '${draft.status}'`) };
        }
        const line = draft.lines.find((l) => l.lineNo === args.lineNo);
        if (!line) {
          return { result: jsonErr("line_not_found", `Line ${args.lineNo} not found in draft '${args.draftId}'`) };
        }

        const fieldKey = args.field as keyof DraftLineItem;
        const currentValue = (line[fieldKey] ?? null) as string | null;
        if (currentValue !== expectedOldValue) {
          return {
            result: jsonErr("precondition_failed", "Draft field value has changed since last observed", {
              draftId: args.draftId,
              lineNo: args.lineNo,
              field: args.field,
              expectedOldValue,
              actualCurrentValue: currentValue,
            }),
          };
        }
        if (currentValue === proposedNewValue) {
          return { result: jsonErr("no_op_patch", "proposedNewValue is identical to currentValue") };
        }

        return {
          result: jsonOk({
            status: "proposed",
            persisted: false,
            preconditionsMet: true,
            patchId: `patch_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
            patch: {
              draftId: args.draftId,
              lineNo: args.lineNo,
              field: args.field,
              expectedOldValue,
              proposedNewValue,
              nextLineStatus: "pending",
              ...(typeof args.reason === "string" ? { reason: args.reason } : {}),
            },
          }),
        };
      },
    }),

    // 13. metrics_get (§8-I)
    makeBusinessTool({
      name: "metrics_get",
      description:
        "Compute deterministic financial metrics (P/E, earnings growth, PEG, Net Debt / EBITDA) at knownAt with strict currency/unit/period validation and provenance factIds.",
      inputSchema: {
        type: "object",
        required: ["instrumentId"],
        properties: {
          instrumentId: { type: "integer" },
          asOf: { type: "string" },
        },
        additionalProperties: false,
      },
      handler: (args, context, knownAt) => {
        if (typeof args.instrumentId !== "number" || !Number.isSafeInteger(args.instrumentId)) {
          return { result: jsonErr("invalid_args", "instrumentId must be an integer") };
        }
        const asOf = parseOptionalInstant(args.asOf, "asOf");
        let result: ReturnType<typeof computeInstrumentMetrics>;
        try {
          result = computeInstrumentMetrics({
            db,
            instrumentId: args.instrumentId,
            sessionId: context.sessionId,
            ...turnMetaFromContext(context),
            toolCallId: context.toolCallId,
            knownAt,
            ...(asOf !== null ? { asOf } : {}),
            registry,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (message.includes("not found")) {
            return { result: jsonErr("not_found", message) };
          }
          throw err;
        }

        const producedFactIds: string[] = [];
        if (result.priceFact) producedFactIds.push(result.priceFact.factId);
        for (const f of Object.values(result.fundamentalFacts)) producedFactIds.push(f.factId);
        for (const m of Object.values(result.metrics)) {
          if (m.status === "ok") producedFactIds.push(m.factId);
        }

        return { factIds: producedFactIds, result: jsonOk(result) };
      },
    }),

    // 14. calc (§8-I)
    makeBusinessTool({
      name: "calc",
      description:
        "Safely evaluate an exact rational arithmetic expression (+ - * / parentheses) referencing current-session factIds, allowlisted dimensionless literals (0, 1, 2, 100), and optional declared method:// constants.",
      inputSchema: {
        type: "object",
        required: ["expression", "factIds"],
        properties: {
          expression: { type: "string" },
          factIds: { type: "array", items: { type: "string" } },
          constants: { type: "object", additionalProperties: { type: "string" } },
          unit: { type: "string" },
          displayPrecision: { type: "integer" },
          label: { type: "string" },
        },
        additionalProperties: false,
      },
      handler: (args, context, knownAt) => {
        if (typeof args.expression !== "string") {
          return { result: jsonErr("invalid_args", "expression must be a string") };
        }
        if (!Array.isArray(args.factIds) || !args.factIds.every((id) => typeof id === "string")) {
          return { result: jsonErr("invalid_args", "factIds must be an array of strings") };
        }
        let constants: Record<string, string> | undefined;
        if (args.constants !== undefined) {
          if (typeof args.constants !== "object" || args.constants === null || Array.isArray(args.constants)) {
            return { result: jsonErr("invalid_args", "constants must be a string-to-URI map") };
          }
          constants = {};
          for (const [k, v] of Object.entries(args.constants as Record<string, unknown>)) {
            if (typeof v !== "string") {
              return { result: jsonErr("invalid_args", `constants['${k}'] must be a method:// URI string`) };
            }
            constants[k] = v;
          }
        }

        const output = evaluateSafeCalc({
          expression: args.expression,
          factIds: args.factIds,
          ...(constants !== undefined ? { constants } : {}),
          ...(options.declaredMethodConstants !== undefined ? { declaredMethodConstants: options.declaredMethodConstants } : {}),
          sessionId: context.sessionId,
          ...turnMetaFromContext(context),
          toolCallId: context.toolCallId,
          knownAt,
          registry,
          ...(typeof args.unit === "string" ? { unit: args.unit } : {}),
          ...(typeof args.displayPrecision === "number" ? { displayPrecision: args.displayPrecision } : {}),
          ...(typeof args.label === "string" ? { label: args.label } : {}),
        });

        return {
          factIds: [output.fact.factId],
          result: jsonOk({
            factId: output.fact.factId,
            value: output.value,
            unit: output.unit,
            precision: output.precision,
            expression: output.expression,
            constants: output.constants,
            lineage: output.fact.lineage,
          }),
        };
      },
    }),
  ];

  return { tools, registry };
}

export type ReadOnlyMcpRuntime = {
  readonly db: DatabaseSync;
  readonly server: McpHttpServer;
  readonly registry: SessionFactRegistry;
  readonly coordinator: TurnCoordinator;
  readonly toolNames: readonly ReadOnlyMcpToolName[];
  close(): Promise<void>;
};

export type StartReadOnlyMcpRuntimeOptions = {
  readonly ledgerPath: string;
  readonly now?: () => Date;
  readonly timeZone?: string;
  readonly defaultDayTz?: string;
  readonly defaultDisplayCurrency?: Currency;
  readonly reportStore?: ReadOnlyReportStore;
  readonly draftStore?: ReadOnlyDraftStore;
  readonly declaredMethodConstants?: ReadonlyMap<string, MethodConstantDeclaration> | readonly MethodConstantDeclaration[];
  readonly mcpOptions?: Pick<McpServerOptions, "defaultSessionTtlMs">;
  readonly includeHealthTool?: boolean;
};

/**
 * Opens the ledger in strict read-only mode (mode=ro + PRAGMA query_only = ON) and starts
 * a local loopback HTTP MCP server with the full read-only toolset and per-turn coordinator.
 */
export async function startReadOnlyMcpRuntime(options: StartReadOnlyMcpRuntimeOptions): Promise<ReadOnlyMcpRuntime> {
  const db = openLedgerReader(options.ledgerPath);
  const registry = new SessionFactRegistry();
  const nowDate = options.now ?? (() => new Date());

  let coordinator: TurnCoordinator | undefined;
  const auditedToolCallIds = new Set<string>();

  const { tools } = createReadOnlyMcpTools({
    db,
    registry,
    ...(options.reportStore !== undefined ? { reportStore: options.reportStore } : {}),
    ...(options.draftStore !== undefined ? { draftStore: options.draftStore } : {}),
    ...(options.declaredMethodConstants !== undefined ? { declaredMethodConstants: options.declaredMethodConstants } : {}),
    ...(options.defaultDayTz !== undefined ? { defaultDayTz: options.defaultDayTz } : {}),
    ...(options.defaultDisplayCurrency !== undefined ? { defaultDisplayCurrency: options.defaultDisplayCurrency } : {}),
    onToolCall: (event) => {
      auditedToolCallIds.add(event.toolCallId);
      if (coordinator) {
        coordinator.recordToolCall({
          sessionId: event.sessionId,
          turnId: event.turnId,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          knownAt: event.knownAt,
          factIds: event.factIds,
          isError: event.isError,
          ...(event.errorCode !== undefined ? { errorCode: event.errorCode } : {}),
        });
      }
    },
  });

  const server = await startMcpServer(
    () => ({
      queryOnly: (db.prepare("PRAGMA query_only").get() as { query_only?: number } | undefined)?.query_only === 1,
    }),
    {
      ...options.mcpOptions,
      now: () => nowDate().getTime(),
      tools,
      includeHealthTool: options.includeHealthTool ?? false,
      onToolCallAudit: (event) => {
        if (auditedToolCallIds.delete(event.toolCallId)) {
          return;
        }
        if (coordinator) {
          const parsedKnownAt = event.knownAt ? parseInstant(event.knownAt) : null;
          coordinator.recordToolCall({
            sessionId: event.sessionId,
            turnId: event.turnId,
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            knownAt: parsedKnownAt?.ok ? parsedKnownAt.value : null,
            factIds: [],
            isError: event.isError,
            ...(event.errorCode !== undefined ? { errorCode: event.errorCode } : {}),
          });
        }
      },
    },
  );

  coordinator = new TurnCoordinator({
    db,
    now: nowDate,
    ...(options.timeZone !== undefined ? { timeZone: options.timeZone } : {}),
    mcpServer: server,
  });

  return {
    db,
    server,
    registry,
    coordinator,
    toolNames: READ_ONLY_MCP_TOOL_NAMES,
    async close() {
      await server.close();
      db.close();
    },
  };
}
