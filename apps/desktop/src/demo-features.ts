import type { DatabaseSync } from "node:sqlite";
import { type Decimal, type Instant, instantFromDate } from "@chaosland/kernel";
import type { LedgerRepository } from "@chaosland/ledger";
import type { AdvisorHostService } from "./advisor-service.js";
import type { CognitionHostService } from "./cognition-service.js";
import { readSources, type StoredSource } from "./connector-service.js";
import { writeStructuredFileAtomic } from "./data-layout.js";

// Demo-only content for the P7 features, written ONLY into the demo ledger / demo folders (demo-ledger.db,
// demo-notes/, demo-reports/, demo-connectors.json). All companies' numbers below are fictional.

const DEMO_FEATURES_MARKER = "demo.features_version";
const DEMO_FEATURES_VERSION = "p7-1";
const DEMO_FUNDAMENTALS_CONNECTOR = 9003;
export const DEMO_MANUAL_ACCOUNT_LABEL = "演示手动账户（截图导入）";

type Spec = readonly [metric: string, value: string, unit: string];

const PERIOD_END = "2026-03-31T00:00:00.000Z";
const PRIOR_PERIOD_END = "2025-03-31T00:00:00.000Z";
const FUND_AS_OF = "2026-06-18T00:00:00.000Z";

const FUNDAMENTALS: Readonly<
  Record<string, { readonly rows: readonly Spec[]; readonly prevInventory?: Spec; readonly peHistory?: readonly string[] }>
> = {
  AAPL: {
    rows: [
      ["eps_ttm", "6.8", "USD/share"],
      ["eps_growth_yoy", "11", "percent"],
      ["revenue_growth_yoy", "8", "percent"],
      ["net_income_growth_yoy", "10", "percent"],
      ["net_debt", "-25", "USD_B"],
      ["ebitda_ttm", "135", "USD_B"],
      ["roe", "36", "percent"],
      ["roic", "29", "percent"],
      ["operating_cash_flow_ttm", "112", "USD_B"],
      ["capex_ttm", "11", "USD_B"],
      ["inventory", "6.8", "USD_B"],
    ],
    prevInventory: ["inventory_prev_year", "6.5", "USD_B"],
    peHistory: ["14", "16", "18", "20", "22", "25", "27", "28", "29", "31"],
  },
  MSFT: {
    rows: [
      ["eps_ttm", "12.8", "USD/share"],
      ["eps_growth_yoy", "19", "percent"],
      ["revenue_growth_yoy", "16", "percent"],
      ["net_income_growth_yoy", "20", "percent"],
      ["net_debt", "-40", "USD_B"],
      ["ebitda_ttm", "150", "USD_B"],
      ["roe", "33", "percent"],
      ["roic", "26", "percent"],
      ["operating_cash_flow_ttm", "120", "USD_B"],
      ["capex_ttm", "45", "USD_B"],
    ],
  },
  "0700.HK": {
    rows: [
      ["eps_ttm", "20.5", "HKD/share"],
      ["eps_growth_yoy", "14", "percent"],
      ["revenue_growth_yoy", "11", "percent"],
      ["net_income_growth_yoy", "15", "percent"],
      ["net_debt", "-30", "HKD_B"],
      ["ebitda_ttm", "230", "HKD_B"],
      ["roe", "21", "percent"],
      ["roic", "17", "percent"],
      ["operating_cash_flow_ttm", "250", "HKD_B"],
      ["capex_ttm", "70", "HKD_B"],
    ],
    peHistory: ["15", "17", "18", "20", "22", "24", "26", "28", "30", "35"],
  },
  "600519.SH": {
    rows: [
      ["eps_ttm", "68", "CNY/share"],
      ["eps_growth_yoy", "13", "percent"],
      ["revenue_growth_yoy", "12", "percent"],
      ["net_income_growth_yoy", "13", "percent"],
      ["net_debt", "-150", "CNY_B"],
      ["ebitda_ttm", "105", "CNY_B"],
      ["roe", "32", "percent"],
      ["roic", "30", "percent"],
      ["operating_cash_flow_ttm", "70", "CNY_B"],
      ["capex_ttm", "4", "CNY_B"],
      ["inventory", "45", "CNY_B"],
    ],
    prevInventory: ["inventory_prev_year", "40", "CNY_B"],
  },
};

function getSetting(db: DatabaseSync, key: string): string | null {
  const row = db.prepare("SELECT value FROM setting WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

function setSetting(db: DatabaseSync, key: string, value: string): void {
  db.prepare("INSERT INTO setting (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
    key,
    value,
  );
}

function instrumentId(db: DatabaseSync, symbol: string): number | null {
  const row = db.prepare("SELECT id FROM instrument WHERE symbol = ? AND class <> 'cash' LIMIT 1").get(symbol) as
    | { id: number }
    | undefined;
  return row?.id ?? null;
}

/** Seeds fictional financials and a manual account into the DEMO ledger only (idempotent). */
export function seedDemoLedgerFeatures(db: DatabaseSync, repo: LedgerRepository): boolean {
  if (getSetting(db, DEMO_FEATURES_MARKER) === DEMO_FEATURES_VERSION) return false;
  const asOf = FUND_AS_OF as Instant;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const [symbol, spec] of Object.entries(FUNDAMENTALS)) {
      const id = instrumentId(db, symbol);
      if (id === null) continue;
      const insert = (metric: string, value: string, unit: string, period: string, periodEnd: string) =>
        repo.insertFundamentalPoint({
          instrumentId: id,
          metric,
          period,
          periodEnd: periodEnd as Instant,
          asOf,
          connectorId: DEMO_FUNDAMENTALS_CONNECTOR,
          recordedAt: asOf,
          value: value as Decimal,
          unit,
        });
      for (const [metric, value, unit] of spec.rows) insert(metric, value, unit, "FY2026", PERIOD_END);
      if (spec.prevInventory)
        insert(spec.prevInventory[0], spec.prevInventory[1], spec.prevInventory[2], "FY2025", PRIOR_PERIOD_END);
      (spec.peHistory ?? []).forEach((value, i) => {
        const year = 2016 + i;
        insert("pe_history", value, "ratio", `FY${year}`, `${year}-12-31T00:00:00.000Z`);
      });
    }
    const hasManual = db.prepare("SELECT 1 FROM account WHERE label = ? LIMIT 1").get(DEMO_MANUAL_ACCOUNT_LABEL);
    if (!hasManual) {
      repo.insertAccount({
        source: { kind: "manual" },
        label: DEMO_MANUAL_ACCOUNT_LABEL,
        institution: "演示证券",
        createdAt: asOf,
      });
    }
    setSetting(db, DEMO_FEATURES_MARKER, DEMO_FEATURES_VERSION);
    db.exec("COMMIT");
    return true;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** Demo 持仓逻辑, a demo saved report and demo data sources (demo folders only). */
export function seedDemoContent(options: {
  readonly db: DatabaseSync;
  readonly cognition: CognitionHostService;
  readonly advisor: AdvisorHostService;
  readonly connectorsFile: string;
  readonly now: () => Date;
}): void {
  const notesMarker = "demo.features_notes";
  if (getSetting(options.db, notesMarker) !== DEMO_FEATURES_VERSION) {
    options.cognition.save(
      {
        instrument: "AAPL",
        status: "holding",
        since: "2025-11-03",
        reviewBy: "2027-03-01",
        falsifiers: ["PEG > 2.5", "营收增速 < 5%", "服务收入连续两季同比下滑"],
        buyThesis: "服务收入占比持续提升，用户黏性很强\n手里现金多，回购稳定",
        assumptions: "换机周期保持稳定，监管不会大幅压低应用商店分成",
        sellCriteria: "估值明显透支时减仓",
      },
      null,
    );
    options.cognition.save(
      {
        instrument: "0700.HK",
        status: "holding",
        since: "2025-06-10",
        reviewBy: "2026-09-30",
        falsifiers: ["P/E > 35", "游戏收入连续两季同比下滑"],
        buyThesis: "社交平台护城河深，广告和游戏都有定价权",
        assumptions: "监管环境保持平稳",
        sellCriteria: "核心用户时长明显下滑时卖出",
      },
      null,
    );
    const aapl = instrumentId(options.db, "AAPL");
    if (aapl !== null) {
      try {
        options.advisor.saveLynchReport({ instrumentId: aapl, category: null, knownAt: null });
      } catch {
        // A demo report is a nice-to-have; the user can always save one from the 投资顾问 page.
      }
    }
    setSetting(options.db, notesMarker, DEMO_FEATURES_VERSION);
  }
  let existingSources: number;
  try {
    existingSources = readSources(options.connectorsFile).length;
  } catch {
    // A damaged demo source list is left as it is (never silently replaced); the page says it is damaged.
    existingSources = -1;
  }
  if (existingSources === 0) {
    const at = instantFromDate(options.now());
    const demoSources: StoredSource[] = [
      {
        id: 100,
        kind: "futu-opend",
        name: "演示富途牛牛",
        host: "127.0.0.1",
        port: 11111,
        secretRefs: {},
        capabilities: ["holdings", "prices"],
        auditStatus: "verified_readonly",
        addedAt: at,
        lastCheckAt: at,
        lastCheckOk: true,
        lastMessage: null,
      },
      {
        id: 101,
        kind: "twelvedata",
        name: "演示行情与财报",
        host: null,
        port: null,
        secretRefs: {},
        capabilities: ["prices", "fundamentals"],
        auditStatus: "verified_readonly",
        addedAt: at,
        lastCheckAt: at,
        lastCheckOk: true,
        lastMessage: null,
      },
    ];
    writeStructuredFileAtomic(options.connectorsFile, { version: 2, nextSourceId: 102, sources: demoSources });
  }
}
