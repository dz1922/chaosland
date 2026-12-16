"""Executable model of 04-domain-model.md: holdings_at, diff, display conversion.

Pure read functions take a sqlite3 connection (can be read-only). No float anywhere.
All arithmetic runs in EXACT: 200 digits and the Inexact trap ON, so any rounding raises
instead of silently breaking the "effects sum exactly" invariant.
"""
import os
import sqlite3
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from decimal import (Context, Decimal, DivisionByZero, Inexact, InvalidOperation,
                     Overflow, ROUND_HALF_EVEN, localcontext)
from typing import Optional

HERE = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'verify')
EXACT = Context(prec=200, traps=[InvalidOperation, DivisionByZero, Overflow, Inexact])

FMT = '%Y-%m-%dT%H:%M:%SZ'
DEFAULT_SETTINGS = {
    'maxAge.equity': 4, 'maxAge.etf': 4, 'maxAge.fund': 4, 'maxAge.other': 4,  # 'other' [ASSUMED]
    'maxAge.crypto': 1, 'maxAge.cash': 4, 'manualMaxAge': 30,
}


# ---------- time helpers (fixed-width canonical instants) ----------
def iso(dt): return dt.strftime(FMT)
def parse(s): return datetime.strptime(s, FMT)
def T(y, mo, d, h=0, mi=0, s=0): return iso(datetime(y, mo, d, h, mi, s))
def shift(s, days=0, seconds=0): return iso(parse(s) + timedelta(days=days, seconds=seconds))


# ---------- 04 §7 日界: dayTz ----------
from zoneinfo import ZoneInfo
from datetime import timezone
DAY_TZ = ['Asia/Shanghai']
CUTOFF = [None]
def local_day(instant):
    return parse(instant).replace(tzinfo=timezone.utc).astimezone(ZoneInfo(DAY_TZ[0])).date()
def local(y, mo, d, h=0, mi=0, s=0):
    """local wall time in dayTz -> canonical UTC instant"""
    return iso(datetime(y, mo, d, h, mi, s, tzinfo=ZoneInfo(DAY_TZ[0])).astimezone(timezone.utc))
def day_cutoff(y, mo, d):
    """04 §7: 「D 日持仓」的截止时刻是 D 日 07:00 (dayTz)"""
    return local(y, mo, d, 7)

# ---------- db ----------
def read_text(name):
    with open(os.path.join(HERE, name)) as f:
        return f.read()


def init_db(path_or_conn, hardened=False):
    conn = sqlite3.connect(path_or_conn) if isinstance(path_or_conn, str) else path_or_conn
    conn.execute('PRAGMA foreign_keys=ON')
    conn.executescript(read_text('schema.sql'))
    if hardened:
        conn.executescript(read_text('hardening.sql'))
    conn.commit()
    return conn


def connect_ro(path):
    conn = sqlite3.connect('file:%s?mode=ro' % path, uri=True)
    conn.execute('PRAGMA query_only=1')
    return conn


def load_settings(conn):
    s = dict(DEFAULT_SETTINGS)
    for k, v in conn.execute('SELECT key, value FROM setting'):
        s[k] = int(v)
    return s


# ---------- builders (writers; used by tests and bench) ----------
def add_instrument(conn, cls, symbol, venue, market, currency, name=None):
    return conn.execute('INSERT INTO instrument(class,symbol,venue,market,currency,name) VALUES(?,?,?,?,?,?)',
                        (cls, symbol, venue, market, currency, name or symbol)).lastrowid


def add_cash(conn, ccy):
    return add_instrument(conn, 'cash', ccy, None, 'OTHER', ccy)


def add_account(conn, label, connector_id=None, external_key=None, hidden=0):
    kind = 'manual' if connector_id is None else 'connector'
    return conn.execute('INSERT INTO account(source_kind,connector_id,external_key,label,hidden) VALUES(?,?,?,?,?)',
                        (kind, connector_id, external_key, label, hidden)).lastrowid


def add_alias(conn, scope_kind, scope_ref, raw_key, raw_name=None):
    return conn.execute('INSERT INTO alias(scope_kind,scope_ref,raw_key,raw_name) VALUES(?,?,?,?)',
                        (scope_kind, str(scope_ref), raw_key, raw_name)).lastrowid


def bind(conn, alias_id, instrument_id, recorded_at, by='user', connector_id=None):
    conn.execute('INSERT INTO alias_binding VALUES(?,?,?,?,?)',
                 (alias_id, recorded_at, instrument_id, by, connector_id))


_run_seq = [0]


def add_capture(conn, account_id, as_of, recorded_at=None, status='ok', lines=(), run_id=None,
                draft_id=None, supersedes=None, reported_total=None, missing=None, error=None):
    """lines: dicts {alias, bucket, qty, price:(amt,ccy)?, value:(amt,ccy)?, cost:(amt,ccy)?}"""
    recorded_at = recorded_at or as_of
    if supersedes is not None:
        origin = 'correction'
    elif run_id is not None:
        origin = 'run'
    elif draft_id is not None:
        origin = 'import'
    else:
        _run_seq[0] += 1
        run_id, origin = 10_000_000 + _run_seq[0], 'run'
    import json
    rt = reported_total or (None, None)
    cols = ['account_id', 'as_of', 'recorded_at', 'origin_kind', 'run_id', 'draft_id', 'supersedes', 'status',
            'reported_total_amount', 'reported_total_ccy', 'missing_json', 'error_json']
    vals = [account_id, as_of, recorded_at, origin, run_id, draft_id, supersedes, status, rt[0], rt[1],
            json.dumps(missing) if status == 'partial' else None,
            json.dumps(error) if status == 'failed' else None]
    has_lc = any(r[1] == 'line_count' for r in conn.execute('PRAGMA table_info(capture)'))
    if has_lc:
        cols.append('line_count'); vals.append(len(lines))
    cid = conn.execute('INSERT INTO capture(%s) VALUES(%s)' % (','.join(cols), ','.join('?' * len(cols))), vals).lastrowid
    insert_lines(conn, cid, lines)
    return cid


def insert_lines(conn, cid, lines, start=1):
    for n, ln in enumerate(lines, start):
        p, v, c = ln.get('price') or (None, None), ln.get('value') or (None, None), ln.get('cost') or (None, None)
        conn.execute('INSERT INTO position_line VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
                     (cid, n, ln['alias'], ln.get('bucket', ''), ln['qty'], ln.get('avail'),
                      c[0], c[1], p[0], p[1], v[0], v[1]))


def add_price(conn, instrument_id, as_of, recorded_at, amount, ccy, connector_id=1):
    conn.execute('INSERT INTO price_point VALUES(?,?,?,?,?,?)',
                 (instrument_id, as_of, recorded_at, amount, ccy, connector_id))


def add_price_fetch(conn, connector_id, at, status, got=None, error=None, wanted=None, run_id=None):
    import json
    conn.execute('INSERT INTO price_fetch(run_id,connector_id,at,status,got,error_json,wanted_json) VALUES(?,?,?,?,?,?,?)',
                 (run_id, connector_id, at, status, got,
                  json.dumps(error) if error else None, json.dumps(wanted) if wanted is not None else None))


# ---------- view types ----------
@dataclass
class Holding:
    account_id: int
    capture_id: int
    line_no: int
    alias_id: int
    bucket: str
    instrument_id: Optional[int]
    qty: Decimal
    hidden: bool
    valuation: dict                      # kind: quoted | reported | unpriced (unpriced has NO usd key)

    @property
    def key(self): return (self.account_id, self.alias_id, self.bucket)
    @property
    def usd(self): return self.valuation.get('usd')


@dataclass
class HoldingsView:
    cutoff: str
    known_at: Optional[str]
    accounts: dict
    holdings: list
    total_usd: Decimal
    gaps: list = field(default_factory=list)
    settings: dict = field(default_factory=dict)

    @property
    def complete(self): return not self.gaps


# ---------- holdings_at ----------
_EFFECTIVE_CAPTURE = """
SELECT c.id, c.as_of, c.recorded_at, c.status FROM capture c
WHERE c.account_id=:acc AND c.status IN ('ok','partial') AND c.as_of<=:cutoff
  AND (:ka IS NULL OR c.recorded_at<=:ka)
  AND NOT EXISTS (SELECT 1 FROM capture s WHERE s.supersedes=c.id AND (:ka IS NULL OR s.recorded_at<=:ka))
ORDER BY c.as_of DESC, c.recorded_at DESC LIMIT 1"""

_LATEST_FAILURE = """
SELECT c.id, c.as_of, c.recorded_at FROM capture c
WHERE c.account_id=:acc AND c.status='failed' AND c.as_of<=:cutoff
  AND (:ka IS NULL OR c.recorded_at<=:ka)
  AND NOT EXISTS (SELECT 1 FROM capture s WHERE s.supersedes=c.id AND (:ka IS NULL OR s.recorded_at<=:ka))
ORDER BY c.as_of DESC, c.recorded_at DESC LIMIT 1"""

_LINES = """
SELECT pl.line_no, pl.alias_id, pl.bucket, pl.qty, pl.rep_price_amount, pl.rep_price_ccy,
       pl.rep_value_amount, pl.rep_value_ccy,
       (SELECT b.instrument_id FROM alias_binding b WHERE b.alias_id=pl.alias_id
         AND (:ka IS NULL OR b.recorded_at<=:ka) ORDER BY b.recorded_at DESC LIMIT 1)
FROM position_line pl WHERE pl.capture_id=:cap ORDER BY pl.line_no"""

_PRICE = """
SELECT as_of, recorded_at, price_amount, price_ccy, connector_id FROM price_point
WHERE instrument_id=:i AND as_of=(SELECT MAX(as_of) FROM price_point WHERE instrument_id=:i AND as_of<=:cutoff
                                   AND (:ka IS NULL OR recorded_at<=:ka))
  AND (:ka IS NULL OR recorded_at<=:ka)
ORDER BY recorded_at DESC, connector_id LIMIT 1"""


def holdings_at(conn, cutoff, known_at=None):
    CUTOFF[0] = cutoff
    st = load_settings(conn)
    thr = {c: shift(cutoff, days=-st['maxAge.' + c]) for c in ('equity', 'etf', 'fund', 'other', 'crypto', 'cash')}
    manual_thr = shift(cutoff, days=-st['manualMaxAge'])
    insts = {r[0]: r for r in conn.execute('SELECT id, class, currency FROM instrument')}
    cash_by_ccy = {}
    for r in conn.execute("SELECT id, symbol FROM instrument WHERE class='cash' ORDER BY id DESC"):
        cash_by_ccy[r[1]] = r[0]                      # duplicates (NULL-venue hole) -> lowest id wins
    price_cache = {}

    def price_of(i):
        if i not in price_cache:
            price_cache[i] = conn.execute(_PRICE, {'i': i, 'cutoff': cutoff, 'ka': known_at}).fetchone()
        return price_cache[i]

    def fx_of(ccy):
        """-> (rate, source, stale, cash_instrument_id) or None"""
        if ccy == 'USD':
            return Decimal(1), 'base', False, None
        cid = cash_by_ccy.get(ccy)
        pp = price_of(cid) if cid is not None else None
        if pp is None:
            return None
        if pp[3] != 'USD':
            raise ValueError('cash price must be quoted in USD, got %s' % pp[3])
        return Decimal(pp[2]), pp, pp[0] < thr['cash'], cid

    accounts, holdings, gaps = {}, [], []
    stale_gaps = {}
    with localcontext(EXACT):
        for acc_id, source_kind, hidden in conn.execute('SELECT id, source_kind, hidden FROM account ORDER BY id').fetchall():
            hidden = bool(hidden)
            p = {'acc': acc_id, 'cutoff': cutoff, 'ka': known_at}
            cap = conn.execute(_EFFECTIVE_CAPTURE, p).fetchone()
            fail = conn.execute(_LATEST_FAILURE, p).fetchone()
            newer_fail = fail if (fail and (cap is None or (fail[1], fail[2]) > (cap[1], cap[2]))) else None
            agaps = []
            if cap is None:
                agaps.append({'kind': 'never-captured', 'account_id': acc_id})
            else:
                if cap[3] == 'partial':
                    agaps.append({'kind': 'source-partial', 'account_id': acc_id, 'capture': cap[0]})
                if source_kind == 'manual' and cap[1] < manual_thr:
                    agaps.append({'kind': 'manual-old', 'account_id': acc_id, 'last_as_of': cap[1]})
            if newer_fail:
                agaps.append({'kind': 'source-failed', 'account_id': acc_id, 'failure': newer_fail[0]})
            accounts[acc_id] = {'kind': 'captured' if cap else 'never-captured', 'capture': cap[0] if cap else None,
                                'as_of': cap[1] if cap else None, 'partial': bool(cap and cap[3] == 'partial'),
                                'failed_since': newer_fail[0] if newer_fail else None, 'hidden': hidden}
            if not hidden:
                gaps.extend(agaps)
            if cap is None:
                continue
            for (line_no, alias_id, bucket, qty, rpa, rpc, rva, rvc, inst_id) in conn.execute(
                    _LINES, {'cap': cap[0], 'ka': known_at}).fetchall():
                qty = Decimal(qty)
                inst = insts.get(inst_id) if inst_id is not None else None
                cls = inst[1] if inst else 'equity'    # unresolved line: no class -> equity default [ASSUMED]
                val = _value_line(qty, inst_id, cls, cap[1], rpa, rpc, rva, rvc, price_of, fx_of, thr, stale_gaps, alias_id)
                if val['kind'] == 'unpriced' and not hidden:
                    gaps.append({'kind': 'unpriced', 'capture': cap[0], 'line_no': line_no, 'why': val['why']})
                holdings.append(Holding(acc_id, cap[0], line_no, alias_id, bucket, inst_id, qty, hidden, val))
        for k, (inst_id, last) in sorted(stale_gaps.items(), key=lambda kv: str(kv[0])):
            gaps.append({'kind': 'stale-price', 'instrument_id': inst_id, 'last_as_of': last})
        total = Decimal(0)
        for h in holdings:
            if not h.hidden and h.usd is not None:
                total = total + h.usd
    return HoldingsView(cutoff, known_at, accounts, holdings, total, gaps, st)


def _value_line(qty, inst_id, cls, cap_as_of, rpa, rpc, rva, rvc, price_of, fx_of, thr, stale_gaps, alias_id):
    qp = price_of(inst_id) if inst_id is not None else None
    rep = None                                       # (local_value, ccy, unit_price|None)
    if rva is not None:
        up = Decimal(rpa) if rpa is not None and rpc == rvc and qty * Decimal(rpa) == Decimal(rva) else None
        rep = (Decimal(rva), rvc, up)
    elif rpa is not None:
        rep = (qty * Decimal(rpa), rpc, Decimal(rpa))
    # 04 §7 估值口径: 截止日和 capture 是同一天(按 dayTz)时用 capture 自带的数; 其余日期用报价.
    # (no quote on a later day -> fall back to the reported number: the lenient reading)
    same_day = local_day(cap_as_of) == local_day(CUTOFF[0])
    use_quote = qp is not None and (rep is None or not same_day)
    if use_quote:
        ccy, up = qp[3], Decimal(qp[2])
        local, asof = qty * up, qp[0]
    elif rep is not None:
        local, ccy, up = rep
        asof = cap_as_of
    else:
        return {'kind': 'unpriced', 'why': 'no-price'}
    fx = fx_of(ccy)
    if fx is None:
        return {'kind': 'unpriced', 'why': 'no-fx'}
    rate, fx_src, fx_stale, fx_inst = fx
    price_stale = asof < thr[cls]
    if price_stale:
        key = ('inst', inst_id) if inst_id is not None else ('alias', alias_id)
        if key not in stale_gaps or asof < stale_gaps[key][1]:
            stale_gaps[key] = (inst_id, asof)
    if fx_stale:
        stale_gaps[('inst', fx_inst)] = (fx_inst, fx_src[0])
    return {'kind': 'quoted' if use_quote else 'reported', 'as_of': asof, 'ccy': ccy, 'local_value': local,
            'unit_price': up, 'fx': rate, 'fx_as_of': None if fx_src == 'base' else fx_src[0],
            'usd': local * rate, 'stale': price_stale or fx_stale,
            'price_connector': qp[4] if use_quote else None}


# ---------- diff ----------
def diff(a: HoldingsView, b: HoldingsView):
    """Change rows whose effects sum EXACTLY to b.total - a.total."""
    changes = []
    amap = {h.key: h for h in a.holdings if not h.hidden}
    bmap = {h.key: h for h in b.holdings if not h.hidden}
    with localcontext(EXACT):
        for key in sorted(set(amap) | set(bmap)):
            h0, h1 = amap.get(key), bmap.get(key)
            if h0 is None:
                if h1.usd is not None:
                    changes.append({'reason': 'opened', 'key': key, 'effect': h1.usd})
                continue
            if h1 is None:
                if h0.usd is not None:
                    changes.append({'reason': 'closed', 'key': key, 'effect': -h0.usd})
                continue
            v0, v1 = h0.valuation, h1.valuation
            if h0.usd is None and h1.usd is None:
                continue
            if h0.usd is None:
                changes.append({'reason': 'price', 'key': key, 'local_price_effect': h1.usd, 'fx_effect': Decimal(0),
                                'note': 'from-unpriced'})
                continue
            if h1.usd is None:
                changes.append({'reason': 'price', 'key': key, 'local_price_effect': -h0.usd, 'fx_effect': Decimal(0),
                                'note': 'to-unpriced'})
                continue
            q0, q1 = h0.qty, h1.qty
            L0, L1, f0, f1 = v0['local_value'], v1['local_value'], v0['fx'], v1['fx']
            p0 = v0['unit_price'] if (v0['unit_price'] is not None and q0 * v0['unit_price'] == L0) else None
            lumped = False
            if q1 != q0:
                if p0 is not None:
                    qeff = (q1 - q0) * p0 * f0
                    local = (L1 - q1 * p0) * f0
                else:                                 # value-only valuation: cannot split without division
                    qeff, local, lumped = (L1 - L0) * f0, Decimal(0), True
                row = {'reason': 'quantity', 'key': key, 'before': q0, 'after': q1, 'effect': qeff}
                if lumped:
                    row['note'] = 'lumped-price-into-quantity'
                changes.append(row)
            else:
                local = (L1 - L0) * f0
            fxe = L1 * (f1 - f0)
            if local != 0 or fxe != 0:
                changes.append({'reason': 'price', 'key': key, 'local_price_effect': local, 'fx_effect': fxe})
        for acc_id, sb in b.accounts.items():
            if sb['hidden']:
                continue
            fb, fa = sb['failed_since'], a.accounts[acc_id]['failed_since']
            if fb is not None and fb != fa:
                changes.append({'reason': 'source-missing', 'account_id': acc_id, 'failure': fb})
    return changes


def effects_sum(changes):
    with localcontext(EXACT):
        s = Decimal(0)
        for c in changes:
            if c['reason'] in ('opened', 'closed', 'quantity'):
                s = s + c['effect']
            elif c['reason'] == 'price':
                s = s + c['local_price_effect'] + c['fx_effect']
        return s


# ---------- display currency ----------
def to_display(conn, usd_total, ccy, cutoff, known_at=None):
    """04 §1 显示币种: no history -> keep USD and say why; never invent a number."""
    if ccy == 'USD':
        return {'kind': 'ok', 'currency': 'USD', 'amount': usd_total}
    row = conn.execute("SELECT id FROM instrument WHERE class='cash' AND symbol=? ORDER BY id LIMIT 1", (ccy,)).fetchone()
    pp = conn.execute(_PRICE, {'i': row[0], 'cutoff': cutoff, 'ka': known_at}).fetchone() if row else None
    if pp is None:
        return {'kind': 'no-fx', 'currency': 'USD', 'amount': usd_total, 'reason': 'no %s rate on or before %s' % (ccy, cutoff)}
    ctx = Context(prec=28, rounding=ROUND_HALF_EVEN)   # display rounding policy [ASSUMED]; 04 is silent
    amount = ctx.divide(usd_total, Decimal(pp[2]))
    stale = pp[0] < shift(cutoff, days=-load_settings(conn)['maxAge.cash'])
    return {'kind': 'ok', 'currency': ccy, 'amount': amount, 'fx_as_of': pp[0], 'stale': stale}


# ---------- refreshPrices wanted set (04 §1 显示币种) ----------
def refresh_set(conn, cutoff, known_at, display_ccy):
    view = holdings_at(conn, cutoff, known_at)
    want = {h.instrument_id for h in view.holdings if h.instrument_id is not None}
    ccys = set()
    for h in view.holdings:
        if h.valuation.get('ccy'):
            ccys.add(h.valuation['ccy'])
    ccys.add(display_ccy)
    ccys.discard('USD')
    for c in ccys:
        r = conn.execute("SELECT id FROM instrument WHERE class='cash' AND symbol=?", (c,)).fetchone()
        if r:
            want.add(r[0])
    return want
