import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { type Currency, type Decimal, type Instant, parseCurrency, parseInstant } from "@chaosland/kernel";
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
import { evaluateSafeCalc } from "./calc.js";
import { SessionFactRegistry } from "./fact-registry.js";
import { computeInstrumentMetrics } from "./metrics.js";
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

export type ReadOnlyMcpToolName = (typeof READ_ONLY_MCP_TOOL_NAMES)[number];

export type StoredReportSummary = {
  readonly reportId: string;
  readonly expert: string;
  readonly title: string;
  readonly createdAt: Instant;
  readonly knownAt: Instant;
  readonly summary: string;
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

export type ScreenshotDraftRecord = {
  readonly draftId: string;
  readonly accountId: number;
  readonly createdAt: Instant;
  readonly status: "editing" | "confirmed" | "discarded";
  readonly lines: readonly DraftLineItem[];
};

export type ReadOnlyReportStore = {
  listReports(filter: {
    readonly reportId?: string;
    readonly expert?: string;
    readonly knownAt: Instant | null;
    readonly limit: number;
  }): readonly StoredReportSummary[];
};

export type ReadOnlyDraftStore = {
  getDraft(draftId: string): ScreenshotDraftRecord | undefined;
};

export type ReadOnlyMcpToolsetOptions = {
  readonly db: DatabaseSync;
  readonly registry?: SessionFactRegistry;
  readonly reportStore?: ReadOnlyReportStore;
  readonly draftStore?: ReadOnlyDraftStore;
  readonly defaultDayTz?: string;
  readonly defaultDisplayCurrency?: Currency;
  readonly onToolCall?: (event: {
    readonly sessionId: string;
    readonly toolCallId: string;
    readonly toolName: string;
    readonly knownAt: Instant | null;
    readonly factIds: readonly string[];
  }) => void;
};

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

function resolveCutoffFromDate(dateStr: string | undefined, knownAt: Instant | null): Instant {
  if (dateStr !== undefined && dateStr.trim().length > 0) {
    const trimmed = dateStr.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      return `${trimmed}T23:59:59.999Z` as Instant;
    }
    const parsed = parseInstant(trimmed);
    if (parsed.ok) return parsed.value;
    throw new Error(`Invalid date '${dateStr}': expected YYYY-MM-DD or ISO Instant`);
  }
  return knownAt ?? (`${new Date().toISOString().slice(0, 23)}Z` as Instant);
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
  knownAt: Instant | null,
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

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export function createReadOnlyMcpTools(options: ReadOnlyMcpToolsetOptions): {
  readonly tools: readonly McpToolDefinition[];
  readonly registry: SessionFactRegistry;
} {
  assertReadOnlyDatabase(options.db);
  const { db } = options;
  const registry = options.registry ?? new SessionFactRegistry();
  const defaultDayTz = options.defaultDayTz ?? "UTC";
  const defaultDisplayCurrency = options.defaultDisplayCurrency ?? ("USD" as Currency);

  const emitAudit = (context: McpToolCallContext, toolName: string, knownAt: Instant | null, factIds: readonly string[]) => {
    options.onToolCall?.({
      sessionId: context.sessionId,
      toolCallId: context.toolCallId,
      toolName,
      knownAt,
      factIds,
    });
  };

  const tools: McpToolDefinition[] = [
    // 1. holdings_get
    {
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
      annotations: READ_ONLY_ANNOTATIONS,
      handler: (args, context) => {
        const knownAt = resolveContextKnownAt(context);
        const cutoff = resolveCutoffFromDate(typeof args.date === "string" ? args.date : undefined, knownAt);
        const display = resolveCurrency(args.displayCurrency, defaultDisplayCurrency);
        const dayTz = typeof args.dayTz === "string" && args.dayTz.length > 0 ? args.dayTz : defaultDayTz;
        const mode = args.mode === "now" ? "now" : "day";
        const includeHidden = args.includeHidden === true;

        const view = holdingsAt(db, buildViewKey(db, cutoff, knownAt, display, dayTz, mode, includeHidden));
        const producedFactIds: string[] = [];

        const totalUsdFact = registry.register({
          value: view.total.usd,
          unit: "USD",
          precision: 2,
          sessionId: context.sessionId,
          toolCallId: context.toolCallId,
          toolName: "holdings_get",
          knownAt,
          asOf: cutoff,
          label: "Portfolio total (USD)",
          lineage: { kind: "holding", sourceTable: "position_line", note: `holdingsAt(${cutoff})` },
        });
        producedFactIds.push(totalUsdFact.factId);

        const totalDisplayFact = view.total.display
          ? registry.register({
              value: view.total.display.amount,
              unit: view.total.display.currency,
              precision: 2,
              sessionId: context.sessionId,
              toolCallId: context.toolCallId,
              toolName: "holdings_get",
              knownAt,
              asOf: cutoff,
              label: `Portfolio total (${view.total.display.currency})`,
              lineage: { kind: "holding", sourceTable: "position_line", note: `holdingsAt(${cutoff})` },
            })
          : null;
        if (totalDisplayFact) producedFactIds.push(totalDisplayFact.factId);

        const holdings = view.holdings.map((h) => {
          const lineSource = h.lines[0];
          const sourceIds = {
            instrument_id: h.instrumentId,
            capture_id: lineSource?.captureId ?? null,
            line_no: lineSource?.lineNo ?? null,
          };
          const qtyFact = registry.register({
            value: h.qty,
            unit: "shares",
            precision: 4,
            sessionId: context.sessionId,
            toolCallId: context.toolCallId,
            toolName: "holdings_get",
            knownAt,
            asOf: lineSource?.captureAsOf ?? cutoff,
            label: `${h.symbol ?? "unbound"} qty`,
            lineage: { kind: "holding", sourceTable: "position_line", sourceIds },
          });
          producedFactIds.push(qtyFact.factId);

          const usdFact = h.usd
            ? registry.register({
                value: h.usd,
                unit: "USD",
                precision: 2,
                sessionId: context.sessionId,
                toolCallId: context.toolCallId,
                toolName: "holdings_get",
                knownAt,
                asOf: cutoff,
                label: `${h.symbol ?? "unbound"} USD value`,
                lineage: { kind: "holding", sourceTable: "position_line", sourceIds },
              })
            : null;
          if (usdFact) producedFactIds.push(usdFact.factId);

          const displayFact = h.display
            ? registry.register({
                value: h.display.amount,
                unit: h.display.currency,
                precision: 2,
                sessionId: context.sessionId,
                toolCallId: context.toolCallId,
                toolName: "holdings_get",
                knownAt,
                asOf: cutoff,
                label: `${h.symbol ?? "unbound"} display value`,
                lineage: { kind: "holding", sourceTable: "position_line", sourceIds },
              })
            : null;
          if (displayFact) producedFactIds.push(displayFact.factId);

          return {
            instrumentId: h.instrumentId,
            symbol: h.symbol,
            name: h.name,
            market: h.market,
            currency: h.currency,
            incomplete: h.incomplete,
            accounts: h.accounts,
            qty: { value: qtyFact.value, factId: qtyFact.factId },
            usd: usdFact ? { value: usdFact.value, currency: "USD", factId: usdFact.factId } : null,
            display: displayFact ? { value: displayFact.value, currency: displayFact.unit, factId: displayFact.factId } : null,
          };
        });

        emitAudit(context, "holdings_get", knownAt, producedFactIds);
        return jsonOk({
          knownAt,
          cutoff,
          displayCurrency: display,
          incomplete: view.incomplete,
          gapCount: view.gaps.length,
          total: {
            usd: { value: totalUsdFact.value, currency: "USD", factId: totalUsdFact.factId },
            display: totalDisplayFact
              ? { value: totalDisplayFact.value, currency: totalDisplayFact.unit, factId: totalDisplayFact.factId }
              : null,
          },
          holdings,
          gaps: view.gaps,
        });
      },
    },

    // 2. holdings_changes
    {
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
      annotations: READ_ONLY_ANNOTATIONS,
      handler: (args, context) => {
        if (typeof args.fromDate !== "string" || typeof args.toDate !== "string") {
          return jsonErr("invalid_args", "fromDate and toDate are required strings");
        }
        const knownAt = resolveContextKnownAt(context);
        const fromCutoff = resolveCutoffFromDate(args.fromDate, knownAt);
        const toCutoff = resolveCutoffFromDate(args.toDate, knownAt);
        const display = resolveCurrency(args.displayCurrency, defaultDisplayCurrency);
        const dayTz = typeof args.dayTz === "string" && args.dayTz.length > 0 ? args.dayTz : defaultDayTz;
        const displayScale = typeof args.displayScale === "number" ? args.displayScale : 2;

        const before = holdingsAt(db, buildViewKey(db, fromCutoff, knownAt, display, dayTz, "day", false));
        const after = holdingsAt(db, buildViewKey(db, toCutoff, knownAt, display, dayTz, "day", false));
        const diff = diffHoldings(before, after, { displayScale });

        const producedFactIds: string[] = [];

        const usdDeltaFact = registry.register({
          value: diff.total.usdDelta,
          unit: "USD",
          precision: displayScale,
          sessionId: context.sessionId,
          toolCallId: context.toolCallId,
          toolName: "holdings_changes",
          knownAt,
          label: "Total USD change",
          lineage: { kind: "change", note: `diffHoldings(${fromCutoff} -> ${toCutoff})` },
        });
        producedFactIds.push(usdDeltaFact.factId);

        const displayDeltaFact = diff.total.displayDelta
          ? registry.register({
              value: diff.total.displayDelta.amount,
              unit: diff.total.displayDelta.currency,
              precision: displayScale,
              sessionId: context.sessionId,
              toolCallId: context.toolCallId,
              toolName: "holdings_changes",
              knownAt,
              label: `Total ${diff.total.displayDelta.currency} change`,
              lineage: { kind: "change", note: `diffHoldings(${fromCutoff} -> ${toCutoff})` },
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
            toolCallId: context.toolCallId,
            toolName: "holdings_changes",
            knownAt,
            label: `change[${idx}] (${change.reason}) USD`,
            lineage: { kind: "change", note: `reason=${change.reason}` },
          });
          producedFactIds.push(usdFact.factId);

          const dispFact =
            roundedDisplay !== null
              ? registry.register({
                  value: roundedDisplay.amount,
                  unit: roundedDisplay.currency,
                  precision: displayScale,
                  sessionId: context.sessionId,
                  toolCallId: context.toolCallId,
                  toolName: "holdings_changes",
                  knownAt,
                  label: `change[${idx}] (${change.reason}) ${roundedDisplay.currency}`,
                  lineage: { kind: "change", note: `reason=${change.reason}` },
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

        emitAudit(context, "holdings_changes", knownAt, producedFactIds);
        return jsonOk({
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
        });
      },
    },

    // 3. accounts_list
    {
      name: "accounts_list",
      description: "List accounts visible at the session knownAt timestamp.",
      inputSchema: {
        type: "object",
        properties: { includeHidden: { type: "boolean" } },
        additionalProperties: false,
      },
      annotations: READ_ONLY_ANNOTATIONS,
      handler: (args, context) => {
        const knownAt = resolveContextKnownAt(context);
        const includeHidden = args.includeHidden === true;
        const hiddenSet = new Set(resolveHiddenAccountsAt(db, knownAt));
        const rows = db
          .prepare(
            `SELECT a.id, a.source_kind, a.connector_id, a.institution, a.masked_number, a.created_at,
                    COALESCE(
                      (SELECT h.label FROM account_label_history h
                       WHERE h.account_id = a.id AND (? IS NULL OR h.recorded_at <= ?)
                       ORDER BY h.recorded_at DESC, h.rowid DESC LIMIT 1),
                      a.label
                    ) AS label
             FROM account a
             WHERE (? IS NULL OR a.created_at <= ?)
             ORDER BY a.id ASC`,
          )
          .all(knownAt, knownAt, knownAt, knownAt) as Array<{
          readonly id: number;
          readonly source_kind: string;
          readonly connector_id: number | null;
          readonly institution: string | null;
          readonly masked_number: string | null;
          readonly created_at: Instant;
          readonly label: string;
        }>;

        const accounts = rows
          .filter((row) => includeHidden || !hiddenSet.has(row.id))
          .map((row) => ({
            id: row.id,
            label: row.label,
            sourceKind: row.source_kind,
            connectorId: row.connector_id,
            institution: row.institution,
            maskedNumber: row.masked_number,
            hidden: hiddenSet.has(row.id),
            createdAt: row.created_at,
          }));

        emitAudit(context, "accounts_list", knownAt, []);
        return jsonOk({ knownAt, accounts });
      },
    },

    // 4. instrument_search
    {
      name: "instrument_search",
      description: "Search instruments by symbol, name, or alias.",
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
      annotations: READ_ONLY_ANNOTATIONS,
      handler: (args, context) => {
        const knownAt = resolveContextKnownAt(context);
        const query = typeof args.query === "string" ? args.query.trim() : "";
        const limit = resolveLimit(args.limit, 50, 200);
        const market = typeof args.market === "string" ? args.market : null;
        const instrumentClass = typeof args.class === "string" ? args.class : null;
        const likePattern = `%${query}%`;

        const rows = db
          .prepare(
            `SELECT i.id, i.class, i.symbol, i.venue, i.market, i.currency,
                    COALESCE(
                      (SELECT h.name FROM instrument_name_history h
                       WHERE h.instrument_id = i.id AND (? IS NULL OR h.recorded_at <= ?)
                       ORDER BY h.recorded_at DESC, h.rowid DESC LIMIT 1),
                      i.name
                    ) AS name
             FROM instrument i
             WHERE (? IS NULL OR i.market = ?)
               AND (? IS NULL OR i.class = ?)
               AND (
                 ? = ''
                 OR i.symbol LIKE ? COLLATE NOCASE
                 OR i.name LIKE ? COLLATE NOCASE
                 OR EXISTS (
                   SELECT 1 FROM alias_binding ab
                   JOIN alias a ON a.id = ab.alias_id
                   WHERE ab.instrument_id = i.id
                     AND (? IS NULL OR ab.recorded_at <= ?)
                     AND (a.raw_key LIKE ? COLLATE NOCASE OR COALESCE(a.raw_name, '') LIKE ? COLLATE NOCASE)
                 )
               )
             ORDER BY i.id ASC
             LIMIT ?`,
          )
          .all(
            knownAt,
            knownAt,
            market,
            market,
            instrumentClass,
            instrumentClass,
            query,
            likePattern,
            likePattern,
            knownAt,
            knownAt,
            likePattern,
            likePattern,
            limit,
          );

        emitAudit(context, "instrument_search", knownAt, []);
        return jsonOk({ knownAt, instruments: rows });
      },
    },

    // 5. prices_history
    {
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
      annotations: READ_ONLY_ANNOTATIONS,
      handler: (args, context) => {
        if (typeof args.instrumentId !== "number" || !Number.isSafeInteger(args.instrumentId)) {
          return jsonErr("invalid_args", "instrumentId must be an integer");
        }
        const knownAt = resolveContextKnownAt(context);
        const fromInstant = parseOptionalInstant(args.from, "from");
        const toInstant = parseOptionalInstant(args.to, "to");
        const limit = resolveLimit(args.limit, 100, 500);

        const rows = db
          .prepare(
            `SELECT instrument_id, as_of, connector_id, recorded_at, price_amount, price_ccy
             FROM price_point
             WHERE instrument_id = ?
               AND (? IS NULL OR recorded_at <= ?)
               AND (? IS NULL OR as_of >= ?)
               AND (? IS NULL OR as_of <= ?)
             ORDER BY as_of DESC, connector_id ASC, recorded_at DESC`,
          )
          .all(args.instrumentId, knownAt, knownAt, fromInstant, fromInstant, toInstant, toInstant) as Array<{
          readonly instrument_id: number;
          readonly as_of: Instant;
          readonly connector_id: number;
          readonly recorded_at: Instant;
          readonly price_amount: Decimal;
          readonly price_ccy: string;
        }>;

        // Deduplicate (as_of, connector_id) keeping latest recorded_at <= knownAt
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

        emitAudit(context, "prices_history", knownAt, producedFactIds);
        return jsonOk({ knownAt, instrumentId: args.instrumentId, prices });
      },
    },

    // 6. fundamentals_get
    {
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
      annotations: READ_ONLY_ANNOTATIONS,
      handler: (args, context) => {
        if (typeof args.instrumentId !== "number" || !Number.isSafeInteger(args.instrumentId)) {
          return jsonErr("invalid_args", "instrumentId must be an integer");
        }
        const knownAt = resolveContextKnownAt(context);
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
               AND (? IS NULL OR recorded_at <= ?)
               AND (? IS NULL OR period = ?)
             ORDER BY metric ASC, period_end DESC, as_of DESC, recorded_at DESC`,
          )
          .all(args.instrumentId, knownAt, knownAt, period, period) as Array<{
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
            precision: row.unit === "percent" ? 2 : 4,
            sessionId: context.sessionId,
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

        emitAudit(context, "fundamentals_get", knownAt, producedFactIds);
        return jsonOk({ knownAt, instrumentId: args.instrumentId, points });
      },
    },

    // 7. captures_get
    {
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
      annotations: READ_ONLY_ANNOTATIONS,
      handler: (args, context) => {
        const knownAt = resolveContextKnownAt(context);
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
             WHERE (? IS NULL OR recorded_at <= ?)
               AND (? IS NULL OR account_id = ?)
               AND (? IS NULL OR as_of >= ?)
               AND (? IS NULL OR as_of <= ?)
               AND (? IS NULL OR status = ?)
             ORDER BY as_of DESC, recorded_at DESC
             LIMIT ?`,
          )
          .all(
            knownAt,
            knownAt,
            accountId,
            accountId,
            fromInstant,
            fromInstant,
            toInstant,
            toInstant,
            status,
            status,
            limit,
          ) as Array<{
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
                  toolCallId: context.toolCallId,
                  toolName: "captures_get",
                  knownAt,
                  asOf: row.as_of,
                  lineage: { kind: "capture", sourceTable: "capture", sourceIds: { capture_id: row.id } },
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

        emitAudit(context, "captures_get", knownAt, producedFactIds);
        return jsonOk({ knownAt, captures });
      },
    },

    // 8. reports_get
    {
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
      annotations: READ_ONLY_ANNOTATIONS,
      handler: (args, context) => {
        const knownAt = resolveContextKnownAt(context);
        const limit = resolveLimit(args.limit, 20, 100);
        const reports = options.reportStore
          ? options.reportStore.listReports({
              ...(typeof args.reportId === "string" ? { reportId: args.reportId } : {}),
              ...(typeof args.expert === "string" ? { expert: args.expert } : {}),
              knownAt,
              limit,
            })
          : [];
        emitAudit(context, "reports_get", knownAt, []);
        return jsonOk({ knownAt, reports });
      },
    },

    // 9. data_health
    {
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
      annotations: READ_ONLY_ANNOTATIONS,
      handler: (args, context) => {
        const knownAt = resolveContextKnownAt(context);
        const cutoff = resolveCutoffFromDate(typeof args.date === "string" ? args.date : undefined, knownAt);
        const display = resolveCurrency(args.displayCurrency, defaultDisplayCurrency);
        const dayTz = typeof args.dayTz === "string" && args.dayTz.length > 0 ? args.dayTz : defaultDayTz;

        const view = holdingsAt(db, buildViewKey(db, cutoff, knownAt, display, dayTz, "day", false));
        const failedFetches = db
          .prepare(
            `SELECT id, connector_id, at, recorded_at, error_json, wanted_json
             FROM price_fetch
             WHERE status = 'failed' AND (? IS NULL OR recorded_at <= ?)
             ORDER BY at DESC
             LIMIT 20`,
          )
          .all(knownAt, knownAt);

        const gapCountFact = registry.register({
          value: String(view.gaps.length) as Decimal,
          unit: "count",
          precision: 0,
          sessionId: context.sessionId,
          toolCallId: context.toolCallId,
          toolName: "data_health",
          knownAt,
          label: "Active gap count",
          lineage: { kind: "health", note: `holdingsAt(${cutoff})` },
        });

        emitAudit(context, "data_health", knownAt, [gapCountFact.factId]);
        return jsonOk({
          knownAt,
          cutoff,
          incomplete: view.incomplete,
          gapCount: { value: gapCountFact.value, factId: gapCountFact.factId },
          gaps: view.gaps,
          recentFailedPriceFetches: failedFetches,
        });
      },
    },

    // 10. lineage
    {
      name: "lineage",
      description: "Return full ledger provenance lineage chain for a factId produced in the current session.",
      inputSchema: {
        type: "object",
        required: ["factId"],
        properties: { factId: { type: "string" } },
        additionalProperties: false,
      },
      annotations: READ_ONLY_ANNOTATIONS,
      handler: (args, context) => {
        if (typeof args.factId !== "string" || args.factId.trim().length === 0) {
          return jsonErr("invalid_args", "factId must be a non-empty string");
        }
        const knownAt = resolveContextKnownAt(context);
        const raw = registry.get(args.factId);
        if (!raw) {
          return jsonErr("unknown_fact", `Fact '${args.factId}' not found`);
        }
        if (raw.sessionId !== context.sessionId) {
          return jsonErr("cross_session_fact", `Fact '${args.factId}' does not belong to this session`);
        }
        const chain = registry.getLineageChain(args.factId, context.sessionId);
        emitAudit(context, "lineage", knownAt, []);
        return jsonOk({ lineage: chain });
      },
    },

    // 11. draft_get
    {
      name: "draft_get",
      description: "Read a screenshot import draft without mutating any state.",
      inputSchema: {
        type: "object",
        required: ["draftId"],
        properties: { draftId: { type: "string" } },
        additionalProperties: false,
      },
      annotations: READ_ONLY_ANNOTATIONS,
      handler: (args, context) => {
        if (typeof args.draftId !== "string" || args.draftId.trim().length === 0) {
          return jsonErr("invalid_args", "draftId must be a non-empty string");
        }
        const knownAt = resolveContextKnownAt(context);
        const draft = options.draftStore?.getDraft(args.draftId);
        if (!draft) {
          return jsonErr("draft_not_found", `Draft '${args.draftId}' not found`);
        }
        emitAudit(context, "draft_get", knownAt, []);
        return jsonOk({ draft });
      },
    },

    // 12. draft_propose_patch (validates preconditions ONLY; never writes to DB or mutates draft)
    {
      name: "draft_propose_patch",
      description:
        "Validate preconditions and propose a targeted patch for a screenshot draft line. Never writes to the ledger or mutates the draft.",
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
      annotations: READ_ONLY_ANNOTATIONS,
      handler: (args, context) => {
        if (
          typeof args.draftId !== "string" ||
          typeof args.lineNo !== "number" ||
          !Number.isSafeInteger(args.lineNo) ||
          typeof args.field !== "string"
        ) {
          return jsonErr("invalid_args", "draftId, integer lineNo, and field are required");
        }
        if (!PATCHABLE_DRAFT_FIELDS.has(args.field as keyof DraftLineItem)) {
          return jsonErr("invalid_field", `Field '${args.field}' cannot be patched`);
        }
        const expectedOldValue =
          args.expectedOldValue === null || typeof args.expectedOldValue === "string" ? args.expectedOldValue : undefined;
        const proposedNewValue =
          args.proposedNewValue === null || typeof args.proposedNewValue === "string" ? args.proposedNewValue : undefined;
        if (expectedOldValue === undefined || proposedNewValue === undefined) {
          return jsonErr("invalid_args", "expectedOldValue and proposedNewValue must be string or null");
        }

        const draft = options.draftStore?.getDraft(args.draftId);
        if (!draft) {
          return jsonErr("draft_not_found", `Draft '${args.draftId}' not found`);
        }
        if (draft.status !== "editing") {
          return jsonErr("draft_not_editable", `Draft '${args.draftId}' is in status '${draft.status}'`);
        }
        const line = draft.lines.find((l) => l.lineNo === args.lineNo);
        if (!line) {
          return jsonErr("line_not_found", `Line ${args.lineNo} not found in draft '${args.draftId}'`);
        }

        const fieldKey = args.field as keyof DraftLineItem;
        const currentValue = (line[fieldKey] ?? null) as string | null;
        if (currentValue !== expectedOldValue) {
          return jsonErr("precondition_failed", "Draft field value has changed since last observed", {
            draftId: args.draftId,
            lineNo: args.lineNo,
            field: args.field,
            expectedOldValue,
            actualCurrentValue: currentValue,
          });
        }
        if (currentValue === proposedNewValue) {
          return jsonErr("no_op_patch", "proposedNewValue is identical to currentValue");
        }

        const knownAt = resolveContextKnownAt(context);
        emitAudit(context, "draft_propose_patch", knownAt, []);
        return jsonOk({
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
        });
      },
    },

    // 13. metrics_get (§8-I)
    {
      name: "metrics_get",
      description:
        "Compute deterministic Decimal financial metrics (P/E, earnings growth, PEG, Net Debt / EBITDA) with explicit formulas, input factIds, and missing-field reporting.",
      inputSchema: {
        type: "object",
        required: ["instrumentId"],
        properties: {
          instrumentId: { type: "integer" },
          asOf: { type: "string" },
        },
        additionalProperties: false,
      },
      annotations: READ_ONLY_ANNOTATIONS,
      handler: (args, context) => {
        if (typeof args.instrumentId !== "number" || !Number.isSafeInteger(args.instrumentId)) {
          return jsonErr("invalid_args", "instrumentId must be an integer");
        }
        const knownAt = resolveContextKnownAt(context);
        const asOf = parseOptionalInstant(args.asOf, "asOf");
        const result = computeInstrumentMetrics({
          db,
          instrumentId: args.instrumentId,
          sessionId: context.sessionId,
          toolCallId: context.toolCallId,
          knownAt,
          ...(asOf !== null ? { asOf } : {}),
          registry,
        });

        const producedFactIds: string[] = [];
        if (result.priceFact) producedFactIds.push(result.priceFact.factId);
        for (const f of Object.values(result.fundamentalFacts)) producedFactIds.push(f.factId);
        for (const m of Object.values(result.metrics)) {
          if (m.status === "ok") producedFactIds.push(m.factId);
        }

        emitAudit(context, "metrics_get", knownAt, producedFactIds);
        return jsonOk(result);
      },
    },

    // 14. calc (§8-I)
    {
      name: "calc",
      description:
        "Safely evaluate an arithmetic expression (+ - * / parentheses) referencing current-session factIds using exact Decimal arithmetic.",
      inputSchema: {
        type: "object",
        required: ["expression", "factIds"],
        properties: {
          expression: { type: "string" },
          factIds: { type: "array", items: { type: "string" } },
          unit: { type: "string" },
          displayPrecision: { type: "integer" },
          label: { type: "string" },
        },
        additionalProperties: false,
      },
      annotations: READ_ONLY_ANNOTATIONS,
      handler: (args, context) => {
        if (typeof args.expression !== "string") {
          return jsonErr("invalid_args", "expression must be a string");
        }
        if (!Array.isArray(args.factIds) || !args.factIds.every((id) => typeof id === "string")) {
          return jsonErr("invalid_args", "factIds must be an array of strings");
        }
        const knownAt = resolveContextKnownAt(context);
        const output = evaluateSafeCalc({
          expression: args.expression,
          factIds: args.factIds,
          sessionId: context.sessionId,
          toolCallId: context.toolCallId,
          knownAt,
          registry,
          ...(typeof args.unit === "string" ? { unit: args.unit } : {}),
          ...(typeof args.displayPrecision === "number" ? { displayPrecision: args.displayPrecision } : {}),
          ...(typeof args.label === "string" ? { label: args.label } : {}),
        });

        emitAudit(context, "calc", knownAt, [output.fact.factId]);
        return jsonOk({
          factId: output.fact.factId,
          value: output.value,
          unit: output.unit,
          precision: output.precision,
          expression: output.expression,
          lineage: output.fact.lineage,
        });
      },
    },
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

  const { tools } = createReadOnlyMcpTools({
    db,
    registry,
    ...(options.reportStore !== undefined ? { reportStore: options.reportStore } : {}),
    ...(options.draftStore !== undefined ? { draftStore: options.draftStore } : {}),
    ...(options.defaultDayTz !== undefined ? { defaultDayTz: options.defaultDayTz } : {}),
    ...(options.defaultDisplayCurrency !== undefined ? { defaultDisplayCurrency: options.defaultDisplayCurrency } : {}),
    onToolCall: (event) => {
      if (coordinator && coordinator.getCurrentKnownAt(event.sessionId) !== null) {
        coordinator.recordToolCall({
          sessionId: event.sessionId,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          ...(event.knownAt !== null ? { knownAt: event.knownAt } : {}),
          factIds: event.factIds,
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
