"""Tests for 04-domain-model.md.   Run:  python3 -m unittest -v test_domain

Naming:  test_a_.. test_h_..  = the eight required scenarios (design conformance).
         test_probe_..        = adversarial probes. Their docstring starts with
                                HOLE (the design's claim does not hold, test pins the actual behaviour)
                                or AMBIG (04 is silent; the test pins the choice made here).
         @expectedFailure     = the assertion is the claim 04 makes; it fails on the design as written.
"""
import json
import os
import random
import sqlite3
import stat
import tempfile
import unittest
from decimal import Decimal as Dec, localcontext

import model as m
from model import T, shift

KEY_CONNECTOR = 1     # quotes connector
BROKER = 2


def fresh(hardened=False):
    return m.init_db(sqlite3.connect(':memory:'), hardened=hardened)


def totals_equal_effects(tc, v0, v1, changes):
    with localcontext(m.EXACT):
        tc.assertEqual(m.effects_sum(changes), v1.total_usd - v0.total_usd)


class World:
    """Tiny helper to keep tests readable."""

    def __init__(self, hardened=False):
        self.c = fresh(hardened)
        self.inst = {}

    def instrument(self, key, cls, sym, venue, market, ccy):
        self.inst[key] = m.add_instrument(self.c, cls, sym, venue, market, ccy)
        return self.inst[key]

    def cash(self, ccy):
        self.inst[ccy] = m.add_cash(self.c, ccy)
        return self.inst[ccy]

    def acct(self, label, connector=None, ext=None, hidden=0):
        return m.add_account(self.c, label, connector, ext, hidden)

    def alias(self, acc, raw, instrument_key=None, at=T(2026, 1, 1)):
        a = m.add_alias(self.c, 'account', acc, raw)
        if instrument_key is not None:
            m.bind(self.c, a, self.inst[instrument_key], at)
        return a

    def price(self, key, as_of, amount, ccy, rec=None, connector=KEY_CONNECTOR):
        m.add_price(self.c, self.inst[key], as_of, rec or as_of, amount, ccy, connector)


def days(start, n):
    return [shift(start, days=i) for i in range(n)]


# ======================================================================================
class TestA_PriceKeyExpires(unittest.TestCase):
    def setUp(self):
        w = self.w = World()
        w.instrument('AAPL', 'equity', 'AAPL', 'XNAS', 'US', 'USD')
        w.instrument('PA', 'equity', '601318', 'XSHG', 'CN', 'CNY')
        w.instrument('BTC', 'crypto', 'BTC', None, 'CRYPTO', 'USD')
        w.cash('CNY')
        self.manual = w.acct('平安证券 (manual)')
        self.broker = w.acct('Binance', BROKER, 'main')
        a_aapl = w.alias(self.manual, 'AAPL', 'AAPL')
        a_pa = w.alias(self.manual, '中国平安', 'PA')
        a_btc = m.add_alias(w.c, 'connector', 'binance', 'BTC')
        m.bind(w.c, a_btc, w.inst['BTC'], T(2025, 12, 1), 'connector', BROKER)
        # manual upload Mon 2025-12-29, with the source's own reported numbers
        m.add_capture(w.c, self.manual, T(2025, 12, 29, 7), draft_id=1, lines=[
            {'alias': a_aapl, 'qty': '10', 'price': ('250.00', 'USD'), 'value': ('2500.00', 'USD')},
            {'alias': a_pa, 'qty': '1000', 'price': ('50.00', 'CNY'), 'value': ('50000.00', 'CNY')}])
        # connector account: daily, qty only (Binance gives no price)
        for d in days(T(2025, 12, 29, 7), 13):
            m.add_capture(w.c, self.broker, d, lines=[{'alias': a_btc, 'qty': '0.5', 'bucket': 'spot'}])
        # quotes flow Dec 29 .. Jan 2, then the API key expires
        for i, d in enumerate(days(T(2025, 12, 29, 7), 5)):
            w.price('AAPL', d, '%d.00' % (250 + i), 'USD')
            w.price('PA', d, '%d.00' % (50 + i), 'CNY')
            w.price('BTC', d, '%d.00' % (90000 + i), 'USD')
            w.price('CNY', d, '0.1400', 'USD')
        m.add_price_fetch(w.c, KEY_CONNECTOR, T(2025, 12, 29, 7), 'ok', got=4)
        for d in days(T(2026, 1, 3, 7), 8):
            m.add_price_fetch(w.c, KEY_CONNECTOR, d, 'failed', error={'code': 'http_401', 'message': 'invalid api key'},
                              wanted=[w.inst['AAPL'], w.inst['PA'], w.inst['BTC'], w.inst['CNY']])

    def test_a_stale_gap_and_incomplete_total_on_jan10(self):
        v = m.holdings_at(self.w.c, T(2026, 1, 10, 7))
        self.assertFalse(v.complete)
        stale = {g['instrument_id'] for g in v.gaps if g['kind'] == 'stale-price'}
        self.assertEqual(stale, {self.w.inst[k] for k in ('AAPL', 'PA', 'BTC', 'CNY')})
        for h in v.holdings:
            self.assertTrue(h.valuation['stale'], h)
            self.assertEqual(h.valuation['kind'], 'quoted')            # not the Dec-29 statement
        self.assertTrue(all(g['last_as_of'] == T(2026, 1, 2, 7) for g in v.gaps if g['kind'] == 'stale-price'))
        # the total still carries the last known prices (value > 0): flagged, not zero
        self.assertGreater(v.total_usd, 0)

    def test_a_failed_price_fetch_is_queryable(self):
        rows = self.w.c.execute("SELECT at, error_json FROM price_fetch WHERE status='failed' ORDER BY at").fetchall()
        self.assertEqual(len(rows), 8)
        self.assertEqual(rows[0][0], T(2026, 1, 3, 7))
        self.assertEqual(json.loads(rows[0][1])['code'], 'http_401')
        # and "which fetches failed for instrument X" needs json_each: wanted is not relational
        n = self.w.c.execute("SELECT COUNT(*) FROM price_fetch f, json_each(f.wanted_json) j "
                             "WHERE f.status='failed' AND j.value=?", (self.w.inst['AAPL'],)).fetchone()[0]
        self.assertEqual(n, 8)

    def test_probe_silent_carry_inside_maxage(self):
        """HOLE (04 §2 '价格拉不到不会被静默沿用'): fetches failed on Jan 3..Jan 6 but the view is 'complete'
        for equities until age > 4 days. The only trace is price_fetch, which no Gap points at."""
        v = m.holdings_at(self.w.c, T(2026, 1, 6, 7))     # AAPL/PA price age = exactly 4 days -> not stale
        eq = {self.w.inst['AAPL'], self.w.inst['PA']}
        self.assertFalse([g for g in v.gaps if g['kind'] == 'stale-price' and g['instrument_id'] in eq])
        n_failed = self.w.c.execute("SELECT COUNT(*) FROM price_fetch WHERE status='failed' AND at<=?",
                                    (T(2026, 1, 6, 7),)).fetchone()[0]
        self.assertEqual(n_failed, 4)                      # four consecutive failed fetches, zero gaps for equities
        v7 = m.holdings_at(self.w.c, T(2026, 1, 7, 7))
        self.assertTrue([g for g in v7.gaps if g['kind'] == 'stale-price' and g['instrument_id'] in eq])

    def test_probe_crypto_boundary_is_strictly_greater_than_one_day(self):
        """AMBIG (04 §1 过期规则 '早于 cutoff - maxAge'): taken as strict '<'. Crypto at exactly 24h is fresh."""
        btc = self.w.inst['BTC']
        g = lambda t: [x for x in m.holdings_at(self.w.c, t).gaps if x['kind'] == 'stale-price' and x['instrument_id'] == btc]
        self.assertFalse(g(T(2026, 1, 3, 7)))
        self.assertTrue(g(T(2026, 1, 3, 7, 0, 1)))


# ======================================================================================
class TestB_ManualAccountRepricedDaily(unittest.TestCase):
    def setUp(self):
        w = self.w = World()
        w.instrument('MT', 'equity', '600519', 'XSHG', 'CN', 'CNY')
        w.cash('CNY')
        self.acc = w.acct('平安证券')
        self.alias = w.alias(self.acc, '贵州茅台', 'MT')
        self.monday = T(2026, 3, 2, 7)
        self.cap = m.add_capture(w.c, self.acc, self.monday, draft_id=1, lines=[
            {'alias': self.alias, 'qty': '100', 'price': ('1500.00', 'CNY'), 'value': ('150000.00', 'CNY')}])
        for i, d in enumerate(days(T(2026, 3, 2, 6), 50)):          # 06:00 daily, every day
            w.price('MT', d, '%d.50' % (1500 + 3 * i), 'CNY')
            w.price('CNY', d, '0.%d' % (1380 + i), 'USD')

    def test_b_value_moves_without_new_capture(self):
        seen = []
        for i in range(1, 6):
            v = self.w.c and m.holdings_at(self.w.c, shift(self.monday, days=i))
            h = v.holdings[0]
            self.assertEqual(h.capture_id, self.cap)                       # still the Monday capture
            self.assertEqual(h.valuation['kind'], 'quoted')
            with localcontext(m.EXACT):
                self.assertEqual(h.usd, Dec(100) * Dec('%d.50' % (1500 + 3 * i)) * Dec('0.%d' % (1380 + i)))
            seen.append(h.usd)
        self.assertEqual(len(set(seen)), 5)
        mon = m.holdings_at(self.w.c, self.monday).holdings[0]
        self.assertEqual(mon.valuation['kind'], 'reported')                # statement is fresher than the 06:00 quote

    def test_b_manual_old_after_30_days(self):
        old = lambda n: [g for g in m.holdings_at(self.w.c, shift(self.monday, days=n)).gaps if g['kind'] == 'manual-old']
        self.assertFalse(old(29))
        self.assertFalse(old(30))                                           # '超过 30 天' read as strictly greater
        g = old(31)
        self.assertEqual(g, [{'kind': 'manual-old', 'account_id': self.acc, 'last_as_of': self.monday}])
        v = m.holdings_at(self.w.c, shift(self.monday, days=31))
        self.assertFalse(v.complete)
        self.assertEqual(v.holdings[0].valuation['kind'], 'quoted')         # still repriced daily
        self.assertFalse(v.holdings[0].valuation['stale'])


# ======================================================================================
class TestC_FailedFetch(unittest.TestCase):
    def setUp(self):
        w = self.w = World()
        w.instrument('AAPL', 'equity', 'AAPL', 'XNAS', 'US', 'USD')
        self.acc = w.acct('IBKR', BROKER, 'u1')
        al = m.add_alias(w.c, 'connector', 'ibkr', 'AAPL')
        m.bind(w.c, al, w.inst['AAPL'], T(2026, 3, 1), 'connector', BROKER)
        self.caps = {}
        for d in (10, 11, 13):
            self.caps[d] = m.add_capture(w.c, self.acc, T(2026, 3, d, 7), lines=[{'alias': al, 'qty': '10'}])
        self.fail = m.add_capture(w.c, self.acc, T(2026, 3, 12, 7), recorded_at=T(2026, 3, 12, 7, 0, 5),
                                  status='failed', error={'code': 'timeout', 'message': 'gateway timed out'})
        for d in range(10, 14):
            w.price('AAPL', T(2026, 3, d, 6), '%d.00' % (190 + d), 'USD')

    def test_c_failed_day_keeps_last_good_capture_adds_gap_never_zero(self):
        v = m.holdings_at(self.w.c, T(2026, 3, 12, 7, 30))
        self.assertEqual([g['kind'] for g in v.gaps], ['source-failed'])
        self.assertEqual(v.gaps[0]['failure'], self.fail)
        self.assertEqual(v.accounts[self.acc]['capture'], self.caps[11])
        self.assertEqual(v.accounts[self.acc]['failed_since'], self.fail)
        self.assertFalse(v.complete)
        self.assertEqual(v.total_usd, Dec(10) * Dec('202.00'))              # carried qty, today's price, not 0

    def test_c_diff_reports_source_missing_not_closed(self):
        a = m.holdings_at(self.w.c, T(2026, 3, 11, 7, 30))
        b = m.holdings_at(self.w.c, T(2026, 3, 12, 7, 30))
        ch = m.diff(a, b)
        reasons = [c['reason'] for c in ch]
        self.assertNotIn('closed', reasons)
        self.assertNotIn('opened', reasons)
        self.assertEqual([c for c in ch if c['reason'] == 'source-missing'],
                         [{'reason': 'source-missing', 'account_id': self.acc, 'failure': self.fail}])
        totals_equal_effects(self, a, b, ch)

    def test_c_gap_clears_next_good_capture_and_known_at_hides_failure(self):
        self.assertTrue(m.holdings_at(self.w.c, T(2026, 3, 13, 7, 30)).complete)
        v = m.holdings_at(self.w.c, T(2026, 3, 12, 7, 30), known_at=T(2026, 3, 12, 7))   # failure not yet recorded
        self.assertTrue(v.complete)

    def test_c_failed_only_account_is_never_captured_AND_source_failed(self):
        """AMBIG (04 §1 Gap / candidate-1 AccountState): an account with only failed captures. 04 does not say
        whether this is 'never-captured', 'source-failed', or both. Both are emitted here."""
        acc2 = self.w.acct('Futu', BROKER, 'u2')
        f = m.add_capture(self.w.c, acc2, T(2026, 3, 12, 7), status='failed', error={'code': 'x', 'message': 'y'})
        kinds = sorted(g['kind'] for g in m.holdings_at(self.w.c, T(2026, 3, 12, 8)).gaps if g.get('account_id') == acc2)
        self.assertEqual(kinds, ['never-captured', 'source-failed'])


# ======================================================================================
class TestD_Rebinding(unittest.TestCase):
    def setUp(self):
        w = self.w = World()
        w.instrument('A', 'equity', '601318', 'XSHG', 'CN', 'CNY')
        w.instrument('H', 'equity', '2318', 'XHKG', 'HK', 'HKD')
        w.cash('CNY'); w.cash('HKD')
        self.acc = w.acct('平安证券')
        self.al = m.add_alias(w.c, 'account', self.acc, '中国平安', '中国平安')
        m.bind(w.c, self.al, w.inst['A'], T(2026, 3, 2, 7))                 # wrong: A-share
        m.add_capture(w.c, self.acc, T(2026, 3, 2, 7), draft_id=1, lines=[
            {'alias': self.al, 'qty': '1000', 'price': ('45.00', 'HKD'), 'value': ('45000.00', 'HKD')}])
        for i, d in enumerate(days(T(2026, 3, 2, 6), 12)):
            w.price('A', d, '%d.10' % (50 + i), 'CNY', rec=d)
            w.price('CNY', d, '0.1390', 'USD', rec=d)
            w.price('HKD', d, '0.1280', 'USD', rec=d)
        self.dates = [T(2026, 3, d, 7) for d in range(3, 10)]
        self.old = {d: m.holdings_at(self.w.c, d) for d in self.dates}
        self.rebind_at = T(2026, 3, 10, 12)

    def rebind(self, backfill_h=True):
        w = self.w
        if backfill_h:
            for i, d in enumerate(days(T(2026, 3, 2, 6), 12)):               # H-share history backfilled later
                w.price('H', d, '%d.00' % (45 + i), 'HKD', rec=self.rebind_at)
        m.bind(w.c, self.al, w.inst['H'], self.rebind_at)

    @staticmethod
    def same(a, b):
        return (a.holdings, a.total_usd, a.gaps, a.accounts) == (b.holdings, b.total_usd, b.gaps, b.accounts)

    def test_d_null_known_at_uses_new_binding_for_all_history(self):
        self.rebind()
        for d in self.dates:
            h = m.holdings_at(self.w.c, d).holdings[0]
            self.assertEqual(h.instrument_id, self.w.inst['H'], d)
            self.assertEqual(h.valuation['ccy'], 'HKD')
            self.assertEqual(h.valuation['kind'], 'quoted')

    def test_d_known_at_before_rebind_reproduces_old_answer_exactly(self):
        self.rebind()
        pin = shift(self.rebind_at, seconds=-1)
        for d in self.dates:
            self.assertTrue(self.same(self.old[d], m.holdings_at(self.w.c, d, known_at=pin)), d)
            self.assertFalse(self.same(self.old[d], m.holdings_at(self.w.c, d)), d)

    def test_d_rebind_is_visible_in_one_row_only(self):
        n = self.w.c.execute('SELECT COUNT(*) FROM alias_binding').fetchone()[0]
        self.rebind()
        self.assertEqual(self.w.c.execute('SELECT COUNT(*) FROM alias_binding').fetchone()[0], n + 1)

    def test_probe_rebind_does_not_repair_valuation_on_the_capture_day(self):
        """HOLE (04 §0 '改一次绑定，就能修好整段历史'): on the statement's own cutoff the reported value (fresher
        than any quote) wins, so rebinding changes identity but not that day's number."""
        before = m.holdings_at(self.w.c, T(2026, 3, 2, 7)).holdings[0]
        self.rebind()
        after = m.holdings_at(self.w.c, T(2026, 3, 2, 7)).holdings[0]
        self.assertEqual(before.valuation, after.valuation)
        self.assertEqual(after.valuation['kind'], 'reported')
        self.assertEqual(after.instrument_id, self.w.inst['H'])

    def test_probe_rebind_without_price_backfill_degrades_history(self):
        """HOLE: 04 has a backfill rule for display currency but none for rebinding. If the new instrument has no
        price history the old dates silently fall back to the Monday statement and then go stale."""
        self.rebind(backfill_h=False)
        v = m.holdings_at(self.w.c, T(2026, 3, 5, 7))
        self.assertEqual(v.holdings[0].valuation['kind'], 'reported')
        self.assertTrue(v.complete)                                         # 3 days old: no gap at all
        v9 = m.holdings_at(self.w.c, T(2026, 3, 9, 7))
        self.assertTrue(v9.holdings[0].valuation['stale'])
        self.assertEqual([g['kind'] for g in v9.gaps], ['stale-price'])

    def test_probe_diff_across_a_rebind_compares_two_different_securities(self):
        """HOLE: diff keys on (account, alias, bucket). View A before / view B after a rebind yields a 'price'
        change between the A-share and the H-share; Change has no 'instrument-changed' reason."""
        self.rebind()
        a = self.old[T(2026, 3, 5, 7)]
        b = m.holdings_at(self.w.c, T(2026, 3, 6, 7))
        ch = m.diff(a, b)
        self.assertEqual([c['reason'] for c in ch], ['price'])
        totals_equal_effects(self, a, b, ch)

    def test_probe_connector_binding_can_override_a_user_rebind(self):
        """AMBIG (04 §1 AliasBinding.by): latest recorded_at wins regardless of 'by'. A connector re-asserting its
        binding on the next sync silently undoes the user's correction. 04 gives no precedence rule."""
        self.rebind()
        m.bind(self.w.c, self.al, self.w.inst['A'], T(2026, 3, 11, 7), by='connector', connector_id=BROKER)
        self.assertEqual(m.holdings_at(self.w.c, T(2026, 3, 5, 7)).holdings[0].instrument_id, self.w.inst['A'])

    def test_probe_two_bindings_in_the_same_second_collide(self):
        """HOLE-ish (candidate-1 §3 PK (alias_id, recorded_at)): rebinding twice inside one second fails."""
        self.rebind()
        with self.assertRaises(sqlite3.IntegrityError):
            m.bind(self.w.c, self.al, self.w.inst['A'], self.rebind_at)


# ======================================================================================
class TestE_Correction(unittest.TestCase):
    def setUp(self):
        w = self.w = World()
        w.instrument('MT', 'equity', '600519', 'XSHG', 'CN', 'CNY')
        w.cash('CNY')
        self.acc = w.acct('manual')
        self.al = w.alias(self.acc, 'MT', 'MT')
        self.orig = m.add_capture(w.c, self.acc, T(2026, 3, 2, 7), recorded_at=T(2026, 3, 2, 7, 5), draft_id=1,
                                  lines=[{'alias': self.al, 'qty': '1000', 'price': ('10', 'CNY'), 'value': ('10000', 'CNY')}])
        self.fix_at = T(2026, 3, 5, 10)
        self.fix = m.add_capture(w.c, self.acc, T(2026, 3, 2, 7), recorded_at=self.fix_at, supersedes=self.orig,
                                 lines=[{'alias': self.al, 'qty': '100', 'price': ('10', 'CNY'), 'value': ('1000', 'CNY')}])
        w.price('CNY', T(2026, 3, 1, 6), '0.14', 'USD')

    def qty(self, cutoff, ka):
        v = m.holdings_at(self.w.c, cutoff, ka)
        return v.accounts[self.acc]['capture'], v.holdings[0].qty

    def test_e_history_shows_corrected_with_null_known_at(self):
        self.assertEqual(self.qty(T(2026, 3, 6, 7), None), (self.fix, Dec(100)))
        self.assertEqual(self.qty(T(2026, 3, 2, 7), None), (self.fix, Dec(100)))

    def test_e_original_reproducible_with_known_at_before_correction(self):
        self.assertEqual(self.qty(T(2026, 3, 6, 7), shift(self.fix_at, seconds=-1)), (self.orig, Dec(1000)))
        self.assertEqual(self.qty(T(2026, 3, 6, 7), self.fix_at), (self.fix, Dec(100)))

    def test_e_supersedes_is_unique_chain_is_linear(self):
        with self.assertRaises(sqlite3.IntegrityError):
            m.add_capture(self.w.c, self.acc, T(2026, 3, 2, 7), recorded_at=T(2026, 3, 6), supersedes=self.orig, lines=[])
        c2 = m.add_capture(self.w.c, self.acc, T(2026, 3, 2, 7), recorded_at=T(2026, 3, 7), supersedes=self.fix,
                           lines=[{'alias': self.al, 'qty': '101', 'value': ('1', 'CNY')}])
        self.assertEqual(self.qty(T(2026, 3, 8), None), (c2, Dec(101)))
        self.assertEqual(self.qty(T(2026, 3, 8), T(2026, 3, 6)), (self.fix, Dec(100)))

    def test_probe_correction_that_moves_as_of_needs_supersession_logic(self):
        """AMBIG (04 §2 '更正是追加一条记录'; candidate-1 'ledger.correct copies the lines'): 04 never says a
        correction keeps the original asOf. If it may move it (mis-dated screenshot) the original must be hidden by
        supersession, and 'superseded' must be judged against knownAt, not just by existence."""
        bad = m.add_capture(self.w.c, self.acc, T(2026, 3, 9, 7), recorded_at=T(2026, 3, 9, 8), draft_id=2,
                            lines=[{'alias': self.al, 'qty': '7', 'value': ('1', 'CNY')}])
        good = m.add_capture(self.w.c, self.acc, T(2026, 3, 3, 7), recorded_at=T(2026, 3, 11), supersedes=bad,
                             lines=[{'alias': self.al, 'qty': '7', 'value': ('1', 'CNY')}])
        self.assertEqual(self.qty(T(2026, 3, 12), None)[0], good)
        self.assertEqual(self.qty(T(2026, 3, 12), T(2026, 3, 10))[0], bad)

    def test_probe_correction_may_supersede_another_accounts_capture(self):
        """HOLE: nothing (no CHECK, no trigger, no composite FK) stops a correction for account B from superseding
        a capture of account A, or from changing as_of arbitrarily."""
        other = self.w.acct('other manual')
        m.add_capture(self.w.c, other, T(2026, 3, 2, 7), recorded_at=T(2026, 3, 8), supersedes=self.fix, lines=[])
        v = m.holdings_at(self.w.c, T(2026, 3, 9))
        # both captures of account 1 are now 'superseded' (orig by fix, fix by the foreign capture): the account
        # silently turns into never-captured and its holdings vanish
        self.assertEqual(v.accounts[self.acc]['kind'], 'never-captured')
        self.assertEqual([h for h in v.holdings if h.account_id == self.acc], [])


# ======================================================================================
class TestF_AppendOnly(unittest.TestCase):
    def setUp(self):
        w = self.w = World()
        w.instrument('X', 'equity', 'X', 'XNAS', 'US', 'USD')
        self.acc = w.acct('a', BROKER, 'k')
        self.al = m.add_alias(w.c, 'connector', 'k', 'X')
        m.bind(w.c, self.al, w.inst['X'], T(2026, 1, 1))
        self.cap = m.add_capture(w.c, self.acc, T(2026, 1, 2), lines=[{'alias': self.al, 'qty': '1'}])
        w.price('X', T(2026, 1, 2), '10', 'USD')
        m.add_price_fetch(w.c, 1, T(2026, 1, 2), 'ok', got=1)
        m.add_capture(w.c, self.acc, T(2026, 1, 3), status='failed', error={'code': 'e', 'message': 'm'})
        w.c.execute('INSERT INTO capture_waiver VALUES(?,?,?)', (self.cap, 1, 'cost-vs-value'))

    def test_f_update_delete_blocked_on_every_append_only_table(self):
        stmts = [
            "UPDATE capture SET status='failed', error_json='{}' WHERE id=1", "DELETE FROM capture",
            "UPDATE position_line SET qty='999'", "DELETE FROM position_line",
            "UPDATE price_point SET price_amount='999'", "DELETE FROM price_point",
            "UPDATE alias_binding SET instrument_id=NULL", "DELETE FROM alias_binding",
            "UPDATE price_fetch SET got=9", "DELETE FROM price_fetch",
            "UPDATE alias SET raw_key='z'", "DELETE FROM alias",
            "UPDATE capture_waiver SET check_id='z'", "DELETE FROM capture_waiver",
        ]
        for s in stmts:
            with self.assertRaises(sqlite3.DatabaseError, msg=s) as cm:
                self.w.c.execute(s)
            self.assertIn('append-only', str(cm.exception), s)

    def test_f_instrument_only_name_mutable(self):
        self.w.c.execute("UPDATE instrument SET name='Y'")
        for col in ('symbol', 'currency', 'market', 'class'):
            with self.assertRaises(sqlite3.DatabaseError):
                self.w.c.execute("UPDATE instrument SET %s=%s" % (col, "'EUR'" if col != 'class' else "'etf'"))

    def test_f_run_state_forward_only(self):
        c = self.w.c
        c.execute("INSERT INTO run(schedule_id,slot,trigger_kind,state) VALUES(1,?, 'scheduled','running')", (T(2026, 1, 2, 7),))
        c.execute("UPDATE run SET state='succeeded' WHERE id=1")
        with self.assertRaises(sqlite3.DatabaseError):
            c.execute("UPDATE run SET state='running' WHERE id=1")
        with self.assertRaises(sqlite3.IntegrityError):                   # UNIQUE(schedule_id, slot)
            c.execute("INSERT INTO run(schedule_id,slot,trigger_kind,state) VALUES(1,?, 'catch-up','running')", (T(2026, 1, 2, 7),))

    # ---- probes: what the stated mechanism (UPDATE/DELETE triggers) does NOT stop ----
    @staticmethod
    def _replace_price(conn, inst):
        try:
            conn.execute("INSERT OR REPLACE INTO price_point VALUES(?,?,?,?,?,?)", (inst, T(2026, 1, 2), T(2026, 1, 9), '999', 'USD', 1))
        except sqlite3.DatabaseError:
            pass
        return conn.execute("SELECT price_amount FROM price_point WHERE instrument_id=?", (inst,)).fetchone()[0]

    @unittest.expectedFailure
    def test_probe_insert_or_replace_must_not_overwrite_price_point(self):
        """HOLE (04 §2 'SQLite 触发器拦截所有只追加表上的 UPDATE 和 DELETE'): REPLACE deletes the old row without
        firing DELETE triggers (recursive_triggers is OFF by default). Asserts the claim; fails on the design as written."""
        self.assertEqual(self._replace_price(self.w.c, self.w.inst['X']), '10')

    def test_probe_replace_documented_actual_behaviour(self):
        self.assertEqual(self._replace_price(self.w.c, self.w.inst['X']), '999')

    def test_probe_recursive_triggers_pragma_closes_replace_hole_but_is_per_connection(self):
        self.w.c.execute('PRAGMA recursive_triggers=ON')
        self.assertEqual(self._replace_price(self.w.c, self.w.inst['X']), '10')

    def test_probe_hardened_schema_closes_replace_hole(self):
        w = World(hardened=True)
        i = w.instrument('X', 'equity', 'X', 'XNAS', 'US', 'USD')
        w.price('X', T(2026, 1, 2), '10', 'USD')
        self.assertEqual(self._replace_price(w.c, i), '10')

    @unittest.expectedFailure
    def test_probe_cannot_append_line_to_an_existing_capture(self):
        """HOLE (04 §2 'capture 写入后永不改'): UPDATE/DELETE triggers do nothing about INSERT of a new
        position_line under an old capture_id. The capture's content changes."""
        al2 = m.add_alias(self.w.c, 'connector', 'k', 'Y')
        try:
            m.insert_lines(self.w.c, self.cap, [{'alias': al2, 'qty': '5'}], start=2)
        except sqlite3.DatabaseError:
            return
        n = self.w.c.execute('SELECT COUNT(*) FROM position_line WHERE capture_id=?', (self.cap,)).fetchone()[0]
        self.assertEqual(n, 1)

    @unittest.expectedFailure
    def test_probe_failed_capture_has_no_lines_in_sql(self):
        """HOLE (04 §1 '失败没有 lines'): only true in the TS union; SQL lets lines attach to a failed capture."""
        failed = self.w.c.execute("SELECT id FROM capture WHERE status='failed'").fetchone()[0]
        try:
            m.insert_lines(self.w.c, failed, [{'alias': self.al, 'qty': '0'}])
        except sqlite3.DatabaseError:
            return
        self.fail('line attached to a failed capture')

    def test_probe_hardened_seal_blocks_late_lines_and_lines_on_failed(self):
        w = World(hardened=True)
        i = w.instrument('X', 'equity', 'X', 'XNAS', 'US', 'USD')
        acc = w.acct('a', BROKER, 'k'); al = w.alias(acc, 'X', 'X')
        cap = m.add_capture(w.c, acc, T(2026, 1, 2), lines=[{'alias': al, 'qty': '1'}])
        f = m.add_capture(w.c, acc, T(2026, 1, 3), status='failed', error={'code': 'e', 'message': 'm'})
        al2 = w.alias(acc, 'Y')
        for cid in (cap, f):
            with self.assertRaises(sqlite3.DatabaseError):
                m.insert_lines(w.c, cid, [{'alias': al2, 'qty': '5'}], start=9)

    @unittest.expectedFailure
    def test_probe_price_correction_can_be_appended(self):
        """HOLE (candidate-1 §3 price_point PK (instrument_id, as_of, connector_id), append-only): a wrong price
        for the same (instrument, as_of, connector) can never be corrected; recorded_at is not in the key so the
        bitemporal 'knownAt' dimension is unusable for prices."""
        self.w.c.execute("INSERT INTO price_point VALUES(?,?,?,?,?,?)",
                         (self.w.inst['X'], T(2026, 1, 2), T(2026, 1, 9), '11', 'USD', 1))

    def test_probe_price_pk_with_recorded_at_would_work(self):
        c = sqlite3.connect(':memory:')
        c.execute("CREATE TABLE p(i, as_of, rec, amt, cn, PRIMARY KEY(i, as_of, cn, rec)) WITHOUT ROWID")
        c.execute("INSERT INTO p VALUES(1,'a','r1','10',1)")
        c.execute("INSERT INTO p VALUES(1,'a','r2','11',1)")

    def test_probe_run_retry_contradiction(self):
        """HOLE/AMBIG (candidate-1 §5 '重试的快照 run 只插入缺失的 capture' vs §3 'state 只进不退' vs
        UNIQUE(schedule_id, slot)): after 'abandoned' the same run cannot resume and no new run may take the slot."""
        c = self.w.c
        c.execute("INSERT INTO run(schedule_id,slot,trigger_kind,state) VALUES(7,?, 'scheduled','running')", (T(2026, 1, 5, 7),))
        rid = c.execute('SELECT MAX(id) FROM run').fetchone()[0]
        c.execute("UPDATE run SET state='abandoned' WHERE id=?", (rid,))
        with self.assertRaises(sqlite3.DatabaseError):
            c.execute("UPDATE run SET state='running' WHERE id=?", (rid,))
        with self.assertRaises(sqlite3.IntegrityError):
            c.execute("INSERT INTO run(schedule_id,slot,trigger_kind,state) VALUES(7,?, 'catch-up','running')", (T(2026, 1, 5, 7),))

    def test_probe_failed_capture_blocks_same_run_retry(self):
        """AMBIG (UNIQUE(run_id, account_id)): a failed capture occupies the (run, account) slot, so an in-run retry
        that succeeds cannot be recorded."""
        m.add_capture(self.w.c, self.acc, T(2026, 1, 6), run_id=555, status='failed', error={'code': 'e', 'message': 'm'})
        with self.assertRaises(sqlite3.IntegrityError):
            m.add_capture(self.w.c, self.acc, T(2026, 1, 6, 0, 1), run_id=555, lines=[])


# ======================================================================================
class TestG_ChangeEffects(unittest.TestCase):
    def setUp(self):
        w = self.w = World()
        for k, cls, sym, v, mk, ccy in [('AAPL', 'equity', 'AAPL', 'XNAS', 'US', 'USD'), ('TSLA', 'equity', 'TSLA', 'XNAS', 'US', 'USD'),
                                        ('NVDA', 'equity', 'NVDA', 'XNAS', 'US', 'USD'), ('TCT', 'equity', '0700', 'XHKG', 'HK', 'HKD'),
                                        ('PA', 'equity', '601318', 'XSHG', 'CN', 'CNY'), ('BTC', 'crypto', 'BTC', None, 'CRYPTO', 'USD')]:
            w.instrument(k, cls, sym, v, mk, ccy)
        w.cash('HKD'); w.cash('CNY')
        us, hk, cn, cr = (w.acct(n, BROKER, n) for n in ('us', 'hk', 'cn', 'crypto'))
        self.man = w.acct('fund manual')
        al = {k: m.add_alias(w.c, 'connector', 'k', k) for k in ('AAPL', 'TSLA', 'NVDA', 'TCT', 'PA', 'BTC')}
        for k, a in al.items():
            m.bind(w.c, a, w.inst[k], T(2026, 1, 1), 'connector', BROKER)
        fund = m.add_alias(w.c, 'account', self.man, 'X基金')                # never bound: reported-only, value-only
        d0, d1 = T(2026, 3, 10, 7), T(2026, 3, 11, 7)
        cap = lambda acc, d, lines: m.add_capture(w.c, acc, d, lines=lines)
        L = lambda k, q: {'alias': al[k], 'qty': q}
        cap(us, d0, [L('AAPL', '10'), L('TSLA', '5')]);      cap(us, d1, [L('AAPL', '10'), L('NVDA', '3')])
        cap(hk, d0, [L('TCT', '200')]);                      cap(hk, d1, [L('TCT', '200')])
        cap(cn, d0, [L('PA', '1000')]);                      cap(cn, d1, [L('PA', '1500')])
        cap(cr, d0, [L('BTC', '0.123456789012345678')]);     cap(cr, d1, [L('BTC', '0.123456789012345678')])
        m.add_capture(w.c, self.man, T(2026, 3, 9, 7), draft_id=1, lines=[{'alias': fund, 'qty': '100', 'value': ('1234.57', 'CNY')}])
        m.add_capture(w.c, self.man, d1, recorded_at=T(2026, 3, 11, 7, 1), draft_id=2, lines=[{'alias': fund, 'qty': '120', 'value': ('1500.10', 'CNY')}])
        for k, ccy, p0, p1 in [('AAPL', 'USD', '190.1234', '195.5678'), ('TCT', 'HKD', '380.2', '390.7'), ('PA', 'CNY', '48.123', '49.987'),
                               ('BTC', 'USD', '62000.123456789', '63111.987654321'), ('HKD', 'USD', '0.128', '0.12811'),
                               ('CNY', 'USD', '0.1388', '0.139123')]:
            w.price(k, T(2026, 3, 10, 6), p0, ccy); w.price(k, T(2026, 3, 11, 6), p1, ccy)
        w.price('TSLA', T(2026, 3, 10, 6), '250.5', 'USD'); w.price('NVDA', T(2026, 3, 11, 6), '900.25', 'USD')
        self.v0 = m.holdings_at(w.c, d0 if False else T(2026, 3, 10, 7, 30))
        self.v1 = m.holdings_at(w.c, T(2026, 3, 11, 7, 30))

    def test_g_effects_sum_exactly_to_total_change(self):
        ch = m.diff(self.v0, self.v1)
        self.assertEqual(sorted({c['reason'] for c in ch}), ['closed', 'opened', 'price', 'quantity'])
        totals_equal_effects(self, self.v0, self.v1, ch)
        self.assertNotEqual(self.v1.total_usd, self.v0.total_usd)

    def test_g_row_semantics(self):
        ch = m.diff(self.v0, self.v1)
        by = lambda r: [c for c in ch if c['reason'] == r]
        self.assertEqual(len(by('opened')), 1); self.assertEqual(len(by('closed')), 1)
        self.assertEqual(by('opened')[0]['effect'], Dec(3) * Dec('900.25'))
        self.assertEqual(by('closed')[0]['effect'], -(Dec(5) * Dec('250.5')))
        hk = [c for c in by('price') if c['fx_effect'] != 0 and c['local_price_effect'] != 0]
        self.assertGreaterEqual(len(hk), 2)                                # HK and CN both have a local and an fx effect
        q = [c for c in by('quantity')]
        self.assertEqual(len(q), 2)                                        # PA (priced) + value-only fund
        self.assertEqual([c.get('note') for c in q].count('lumped-price-into-quantity'), 1)

    def test_probe_value_only_quantity_change_cannot_be_split_without_division(self):
        """AMBIG (04 §1 Change): 'quantity' and 'price' are separate reasons, but a 'reported' valuation with only a
        total value has no per-unit price. Splitting needs Decimal division (inexact, breaks 'sum EXACTLY'). Here the
        whole local change is lumped into 'quantity'. 04 does not say what to do, nor which order (q·Δp vs Δq·p)."""
        ch = m.diff(self.v0, self.v1)
        lumped = [c for c in ch if c.get('note') == 'lumped-price-into-quantity']
        self.assertEqual(len(lumped), 1)

    def test_g_property_random_exactness(self):
        rnd = random.Random(1234)
        d = lambda lo, hi, dp: Dec(rnd.randint(lo, hi)).scaleb(-dp)
        for trial in range(400):
            def mk(n):
                hs = []
                for i in range(n):
                    q, p, f = d(1, 10 ** 18, 18), d(1, 10 ** 12, 8), d(1, 10 ** 9, 9)
                    with localcontext(m.EXACT):
                        L = q * p
                        v = {'kind': 'quoted', 'local_value': L, 'unit_price': p, 'fx': f, 'usd': L * f}
                    hs.append((i, q, v))
                return hs
            a, b = mk(8), mk(8)
            hsa = [m.Holding(1, 1, i, i, '', None, q, False, v) for i, q, v in a]
            hsb = [m.Holding(1, 2, i, i, '', None, q if rnd.random() < .5 else d(1, 10 ** 18, 18), False, v)
                   for i, q, v in b]
            for h in hsb[:3]:      # recompute valuation for the new qty, and make some value-only
                with localcontext(m.EXACT):
                    p = h.valuation['unit_price']; L = h.qty * p
                    h.valuation = {'kind': 'reported', 'local_value': L, 'unit_price': None if rnd.random() < .5 else p,
                                   'fx': h.valuation['fx'], 'usd': L * h.valuation['fx']}
            for h in hsa[:2]:
                h.valuation = dict(h.valuation, unit_price=None)
            hsb = hsb[:7]
            va = m.HoldingsView('', None, {1: {'hidden': False, 'failed_since': None}}, hsa, Dec(0))
            vb = m.HoldingsView('', None, {1: {'hidden': False, 'failed_since': None}}, hsb, Dec(0))
            with localcontext(m.EXACT):
                va.total_usd = sum((h.usd for h in hsa), Dec(0)); vb.total_usd = sum((h.usd for h in hsb), Dec(0))
            totals_equal_effects(self, va, vb, m.diff(va, vb))

    def test_probe_unpriced_to_priced_has_no_reason_in_design(self):
        """AMBIG (04 §1 Change): a holding that becomes priceable between the views jumps the total but none of
        price/quantity/opened/closed describes it. Here: 'price' with note from-unpriced."""
        w = World()
        w.instrument('Z', 'equity', 'Z', 'XNAS', 'US', 'USD')
        acc = w.acct('a', BROKER, 'z'); al = w.alias(acc, 'Z', 'Z')
        for d in (1, 2):
            m.add_capture(w.c, acc, T(2026, 3, d, 7), lines=[{'alias': al, 'qty': '10'}])
        w.price('Z', T(2026, 3, 2, 6), '5', 'USD')
        a, b = m.holdings_at(w.c, T(2026, 3, 1, 8)), m.holdings_at(w.c, T(2026, 3, 2, 8))
        self.assertEqual(a.holdings[0].valuation, {'kind': 'unpriced', 'why': 'no-price'})
        self.assertNotIn('usd', a.holdings[0].valuation)
        ch = m.diff(a, b)
        self.assertEqual([(c['reason'], c.get('note')) for c in ch], [('price', 'from-unpriced')])
        totals_equal_effects(self, a, b, ch)

    def test_probe_first_capture_of_an_account_looks_like_opened(self):
        """HOLE (04 §1 Change 'opened'): a newly connected account's first capture makes the entire portfolio 'opened'.
        04 has no way to tell 'bought' from 'started tracking'."""
        w = World()
        w.instrument('Z', 'equity', 'Z', 'XNAS', 'US', 'USD')
        old = w.acct('old', BROKER, 'a'); new = w.acct('new', BROKER, 'b')
        al = m.add_alias(w.c, 'connector', 'k', 'Z'); m.bind(w.c, al, w.inst['Z'], T(2026, 1, 1))
        m.add_capture(w.c, old, T(2026, 3, 1, 7), lines=[{'alias': al, 'qty': '1'}])
        m.add_capture(w.c, old, T(2026, 3, 2, 7), lines=[{'alias': al, 'qty': '1'}])
        m.add_capture(w.c, new, T(2026, 3, 2, 7), lines=[{'alias': al, 'qty': '1000'}])     # first ever
        for d in (1, 2):
            w.price('Z', T(2026, 3, d, 6), '10', 'USD')
        a, b = m.holdings_at(w.c, T(2026, 3, 1, 8)), m.holdings_at(w.c, T(2026, 3, 2, 8))
        ch = m.diff(a, b)
        self.assertEqual([c['reason'] for c in ch], ['opened'])
        self.assertEqual(ch[0]['effect'], Dec(10000))
        totals_equal_effects(self, a, b, ch)

    def test_probe_hidden_account_excluded_from_total_diff_and_gaps(self):
        w = World()
        w.instrument('Z', 'equity', 'Z', 'XNAS', 'US', 'USD')
        shown = w.acct('s', BROKER, 'a'); hid = w.acct('h', BROKER, 'b', hidden=1)
        al = m.add_alias(w.c, 'connector', 'k', 'Z'); m.bind(w.c, al, w.inst['Z'], T(2026, 1, 1))
        for acc in (shown, hid):
            for d in (1, 2):
                m.add_capture(w.c, acc, T(2026, 3, d, 7), lines=[{'alias': al, 'qty': '1'}])
        m.add_capture(w.c, hid, T(2026, 3, 3, 7), status='failed', error={'code': 'e', 'message': 'm'})
        for d in (1, 2, 3):
            w.price('Z', T(2026, 3, d, 6), str(10 * d), 'USD')
        a, b = m.holdings_at(w.c, T(2026, 3, 1, 8)), m.holdings_at(w.c, T(2026, 3, 3, 8))
        self.assertEqual(a.total_usd, Dec(10)); self.assertEqual(len(b.holdings), 2)
        self.assertTrue(b.complete)                                     # AMBIG: 04 does not say hidden accounts' gaps are muted
        totals_equal_effects(self, a, b, m.diff(a, b))


# ======================================================================================
class TestH_DisplayCurrency(unittest.TestCase):
    def setUp(self):
        w = self.w = World()
        w.cash('CNY'); w.cash('JPY')
        for i, d in enumerate(days(T(2026, 1, 1, 0), 400)):
            w.price('CNY', d, '0.14', 'USD')
        for d in days(T(2026, 6, 1, 0), 100):                         # JPY history only starts 2026-06-01
            w.price('JPY', d, '0.0064', 'USD', rec=T(2026, 6, 1))

    def test_h_no_fx_history_reports_a_situation_not_a_number(self):
        r = m.to_display(self.w.c, Dec('1000'), 'JPY', T(2026, 3, 1, 7))
        self.assertEqual(r['kind'], 'no-fx')
        self.assertEqual(r['currency'], 'USD')
        self.assertEqual(r['amount'], Dec('1000'))
        self.assertIn('JPY', r['reason'])

    def test_h_after_backfill_boundary_gives_number_and_unknown_ccy_is_no_fx(self):
        r = m.to_display(self.w.c, Dec('64'), 'JPY', T(2026, 6, 10, 7))
        self.assertEqual((r['kind'], r['currency'], r['amount']), ('ok', 'JPY', Dec('10000')))
        self.assertEqual(m.to_display(self.w.c, Dec('64'), 'EUR', T(2026, 6, 10, 7))['kind'], 'no-fx')

    def test_h_stale_display_rate_is_flagged(self):
        r = m.to_display(self.w.c, Dec('64'), 'JPY', T(2026, 9, 20, 7))   # JPY history ended 2026-09-08
        self.assertEqual((r['kind'], r['stale']), ('ok', True))

    def test_probe_display_currency_is_not_part_of_the_view_key(self):
        """AMBIG (04 §2 ViewKey = {cutoff, knownAt}): display currency is a mutable setting outside the key, so a
        pinned report cannot say which currency its numbers were in (the stored total is USD, fine, but the
        rounding/backfill state of the display rate is not reproducible)."""
        self.assertEqual(set(m.HoldingsView.__dataclass_fields__) & {'display_currency'}, set())

    def test_probe_refresh_set_includes_display_and_held_currencies(self):
        w = World()
        w.instrument('PA', 'equity', '601318', 'XSHG', 'CN', 'CNY')
        w.cash('CNY'); w.cash('JPY'); w.cash('HKD')
        acc = w.acct('m'); al = w.alias(acc, 'PA', 'PA')
        fx_only = w.alias(acc, 'hk-unbound')
        m.add_capture(w.c, acc, T(2026, 3, 1, 7), draft_id=1, lines=[
            {'alias': al, 'qty': '1', 'value': ('1', 'CNY')},
            {'alias': fx_only, 'qty': '1', 'value': ('1', 'HKD')}])       # unbound line reported in HKD
        for k in ('CNY', 'HKD'):
            w.price(k, T(2026, 3, 1, 6), '0.14', 'USD')
        w.price('PA', T(2026, 3, 1, 6), '1', 'CNY')
        want = m.refresh_set(w.c, T(2026, 3, 2), None, 'JPY')
        self.assertEqual(want, {w.inst['PA'], w.inst['CNY'], w.inst['JPY'], w.inst['HKD']})


# ======================================================================================
class TestProbes(unittest.TestCase):
    def test_probe_instrument_unique_with_null_venue_is_not_unique(self):
        """HOLE (candidate-1 §3 'Unique (class, symbol, venue)'; venue is NULL for crypto and cash): SQLite treats
        NULLs as distinct, so two 'cash CNY' / two 'crypto BTC' rows are accepted; FX lookup becomes ambiguous."""
        c = fresh()
        m.add_cash(c, 'CNY'); m.add_cash(c, 'CNY')
        m.add_instrument(c, 'crypto', 'BTC', None, 'CRYPTO', 'USD'); m.add_instrument(c, 'crypto', 'BTC', None, 'CRYPTO', 'USD')
        self.assertEqual(c.execute("SELECT COUNT(*) FROM instrument WHERE class='cash' AND symbol='CNY'").fetchone()[0], 2)

    def test_probe_non_canonical_instants_sort_wrong(self):
        """AMBIG (04 §1 'Instant = UTC ISO 8601'): the doc defines canonical Decimal but not canonical Instant.
        '...00.5Z' < '...00Z' is false as strings, so an as-of seek silently misorders. Schema adds a GLOB CHECK."""
        self.assertGreater('2026-01-02T07:00:00Z', '2026-01-02T07:00:00.5Z')       # wrong order as strings
        c = fresh()
        c.execute("INSERT INTO instrument VALUES(1,'cash','CNY',NULL,'OTHER','CNY','CNY')")
        for bad in ('2026-01-02T07:00:00.5Z', '2026-01-02T07:00:00+08:00', '2026-01-02 07:00:00'):
            with self.assertRaises(sqlite3.IntegrityError, msg=bad):
                c.execute("INSERT INTO price_point VALUES(1,?,?,?,?,1)", (bad, T(2026, 1, 3), '1', 'USD'))

    def test_probe_price_currency_vs_instrument_currency_unchecked_and_cash_contradiction(self):
        """AMBIG/contradiction (04 §1 PricePoint 'price: Money … 现金证券的价格 = 每单位多少 USD' vs candidate-1
        Instrument.currency 'For cash, the currency itself'): a CNY cash instrument has currency CNY yet its price is
        in USD. Nothing checks price.currency against instrument.currency for any class (e.g. GBp vs GBP)."""
        w = World()
        w.instrument('AAPL', 'equity', 'AAPL', 'XNAS', 'US', 'USD'); w.cash('CNY')
        w.price('AAPL', T(2026, 1, 2), '10', 'HKD')                                # accepted: AAPL quoted in HKD
        self.assertEqual(w.c.execute("SELECT currency FROM instrument WHERE class='cash'").fetchone()[0], 'CNY')

    def test_probe_cash_price_must_be_usd(self):
        w = World(); w.cash('CNY')
        acc = w.acct('m'); w.instrument('PA', 'equity', 'PA', 'XSHG', 'CN', 'CNY'); al = w.alias(acc, 'PA', 'PA')
        m.add_capture(w.c, acc, T(2026, 1, 2, 7), draft_id=1, lines=[{'alias': al, 'qty': '1', 'value': ('1', 'CNY')}])
        w.price('CNY', T(2026, 1, 2, 6), '1', 'CNY')                               # a "CNY per CNY" cash price
        with self.assertRaises(ValueError):
            m.holdings_at(w.c, T(2026, 1, 2, 8))

    def test_probe_settings_break_known_at_reproduction(self):
        """HOLE (04 §2 双时态 '报告固定 knownAt…仍然能复现当时那份报告'): maxAge/manualMaxAge live in the mutable
        `setting` table and are not part of ViewKey. Same ViewKey, different gaps after the user edits a setting."""
        w = World()
        w.instrument('Z', 'equity', 'Z', 'XNAS', 'US', 'USD')
        acc = w.acct('m'); al = w.alias(acc, 'Z', 'Z')
        m.add_capture(w.c, acc, T(2026, 3, 1, 7), draft_id=1, lines=[{'alias': al, 'qty': '1'}])
        w.price('Z', T(2026, 3, 1, 6), '10', 'USD')
        key = (T(2026, 3, 8, 7), T(2026, 3, 8, 8))                                   # a pinned report key
        self.assertEqual([g['kind'] for g in m.holdings_at(w.c, *key).gaps], ['stale-price'])
        w.c.execute("INSERT INTO setting VALUES('maxAge.equity','10')")
        self.assertEqual(m.holdings_at(w.c, *key).gaps, [])

    def test_probe_hidden_flip_changes_pinned_total(self):
        w = World()
        w.instrument('Z', 'equity', 'Z', 'XNAS', 'US', 'USD')
        acc = w.acct('m'); al = w.alias(acc, 'Z', 'Z')
        m.add_capture(w.c, acc, T(2026, 3, 1, 7), draft_id=1, lines=[{'alias': al, 'qty': '1'}])
        w.price('Z', T(2026, 3, 1, 8), '10', 'USD')
        key = (T(2026, 3, 2, 7), T(2026, 3, 2, 8))
        t0 = m.holdings_at(w.c, *key).total_usd
        w.c.execute('UPDATE account SET hidden=1')
        self.assertEqual((t0, m.holdings_at(w.c, *key).total_usd), (Dec(10), Dec(0)))

    def test_probe_account_has_no_created_at_so_history_before_it_is_incomplete(self):
        """HOLE (04 §1 Gap 'never-captured'; Account has no recordedAt): every historical date before an account's
        first capture is flagged 'never-captured' -> 'data incomplete', although the account did not exist yet."""
        w = World()
        w.instrument('Z', 'equity', 'Z', 'XNAS', 'US', 'USD')
        a1 = w.acct('old', BROKER, 'a'); a2 = w.acct('added in june', BROKER, 'b')
        al = m.add_alias(w.c, 'connector', 'k', 'Z'); m.bind(w.c, al, w.inst['Z'], T(2026, 1, 1))
        m.add_capture(w.c, a1, T(2026, 3, 1, 7), lines=[{'alias': al, 'qty': '1'}])
        m.add_capture(w.c, a2, T(2026, 6, 1, 7), lines=[{'alias': al, 'qty': '1'}])
        w.price('Z', T(2026, 3, 1, 6), '10', 'USD')
        v = m.holdings_at(w.c, T(2026, 3, 1, 8))
        self.assertEqual([g['kind'] for g in v.gaps], ['never-captured'])
        self.assertFalse(v.complete)

    def test_probe_partial_capture_makes_missing_bucket_look_closed(self):
        """HOLE (04 §1 Capture 'partial … missing: SafeError[]', §1 Change 'closed'): partial only says THAT something
        is missing, not WHICH bucket. The view uses the partial's lines alone, so last good 'earn' lines vanish and diff
        reports them 'closed' with a big negative effect (plus a source-partial gap on the view, but not on the diff)."""
        w = World()
        w.instrument('USDT', 'cash', 'USDT', None, 'CRYPTO', 'USDT'); w.cash('USDC')
        w.c.execute("UPDATE price_point SET price_amount=price_amount")          # no-op, keeps style
        acc = w.acct('Binance', BROKER, 'm')
        spot = m.add_alias(w.c, 'connector', 'binance', 'USDC:spot'); earn = m.add_alias(w.c, 'connector', 'binance', 'USDC:earn')
        for a in (spot, earn):
            m.bind(w.c, a, w.inst['USDC'], T(2026, 1, 1), 'connector', BROKER)
        m.add_capture(w.c, acc, T(2026, 3, 1, 7), lines=[{'alias': spot, 'bucket': 'spot', 'qty': '100'},
                                                         {'alias': earn, 'bucket': 'earn', 'qty': '900'}])
        m.add_capture(w.c, acc, T(2026, 3, 2, 7), status='partial', missing=[{'code': 'earn_api', 'message': '500'}],
                      lines=[{'alias': spot, 'bucket': 'spot', 'qty': '100'}])
        for d in (1, 2):
            w.price('USDC', T(2026, 3, d, 6), '1', 'USD')
        a, b = m.holdings_at(w.c, T(2026, 3, 1, 8)), m.holdings_at(w.c, T(2026, 3, 2, 8))
        self.assertEqual([g['kind'] for g in b.gaps], ['source-partial'])
        ch = m.diff(a, b)
        self.assertEqual([(c['reason'], c['effect']) for c in ch], [('closed', Dec(-900))])
        self.assertNotIn('source-missing', [c['reason'] for c in ch])

    def test_probe_connector_account_that_silently_stops_has_no_gap(self):
        """HOLE (04 §2 '拉取失败不等于空账户'): no failed row is written when the host is off, the connector is
        disabled, or the account vanishes at the broker. The view carries the last capture forever and the total
        reads complete. manual-old is only defined for manual accounts."""
        w = World()
        w.instrument('Z', 'equity', 'Z', 'XNAS', 'US', 'USD')
        acc = w.acct('ibkr', BROKER, 'a'); al = m.add_alias(w.c, 'connector', 'k', 'Z'); m.bind(w.c, al, w.inst['Z'], T(2026, 1, 1))
        m.add_capture(w.c, acc, T(2026, 1, 5, 7), lines=[{'alias': al, 'qty': '1'}])
        for i, d in enumerate(days(T(2026, 1, 5, 6), 200)):
            w.price('Z', d, '%d' % (10 + i), 'USD')
        v = m.holdings_at(w.c, T(2026, 7, 1, 7))                                      # 177 days after last capture
        self.assertTrue(v.complete)
        self.assertEqual(v.holdings[0].valuation['kind'], 'quoted')

    def test_probe_reported_value_beats_quote_for_connector_accounts(self):
        """AMBIG (04 §1 'freshest of latest price_point vs the line's reported price/value'): the capture's asOf is
        the pull time (07:00); a quote's asOf is market time (previous close 21:00). A reported price is always
        'fresher', so daily connector accounts never use quotes. Compared times are different kinds of time."""
        w = World()
        w.instrument('Z', 'equity', 'Z', 'XNAS', 'US', 'USD')
        acc = w.acct('ibkr', BROKER, 'a'); al = m.add_alias(w.c, 'connector', 'k', 'Z'); m.bind(w.c, al, w.inst['Z'], T(2026, 1, 1))
        m.add_capture(w.c, acc, T(2026, 3, 2, 7), lines=[{'alias': al, 'qty': '1', 'price': ('100', 'USD'), 'value': ('100', 'USD')}])
        w.price('Z', T(2026, 3, 1, 21), '101', 'USD')              # the genuine D-1 close, 10h earlier by the clock
        h = m.holdings_at(w.c, T(2026, 3, 2, 8)).holdings[0]
        self.assertEqual((h.valuation['kind'], h.usd), ('reported', Dec(100)))

    def test_probe_tie_between_capture_and_quote_goes_to_reported(self):
        """AMBIG: equal timestamps -> 04 is silent; reported chosen here."""
        w = World()
        w.instrument('Z', 'equity', 'Z', 'XNAS', 'US', 'USD')
        acc = w.acct('m'); al = w.alias(acc, 'Z', 'Z')
        m.add_capture(w.c, acc, T(2026, 3, 2, 7), draft_id=1, lines=[{'alias': al, 'qty': '1', 'value': ('100', 'USD')}])
        w.price('Z', T(2026, 3, 2, 7), '101', 'USD')
        self.assertEqual(m.holdings_at(w.c, T(2026, 3, 2, 8)).holdings[0].valuation['kind'], 'reported')

    def test_probe_unbound_stale_line_has_no_instrument_for_its_gap(self):
        """HOLE (04 §1 Gap stale-price {instrumentId}): an unresolved line valued from an old statement is stale but
        Gap requires an instrumentId. Emitted here with instrument_id=None."""
        w = World()
        acc = w.acct('m'); al = w.alias(acc, 'mystery')
        m.add_capture(w.c, acc, T(2026, 3, 1, 7), draft_id=1, lines=[{'alias': al, 'qty': '1', 'value': ('100', 'USD')}])
        v = m.holdings_at(w.c, T(2026, 3, 20, 7))
        self.assertEqual(v.gaps[0]['kind'], 'stale-price'); self.assertIsNone(v.gaps[0]['instrument_id'])
        self.assertEqual(v.holdings[0].instrument_id, None)

    def test_probe_week_long_market_holiday_shows_stale_equities(self):
        """AMBIG/limitation (04 §1 maxAge 4 days '跨过周末和短假期'): a 7-day CN holiday makes every A-share stale,
        so the portfolio total reads 'incomplete' although the data is as fresh as the market allows."""
        w = World()
        w.instrument('PA', 'equity', '601318', 'XSHG', 'CN', 'CNY'); w.cash('CNY')
        acc = w.acct('m'); al = w.alias(acc, 'PA', 'PA')
        m.add_capture(w.c, acc, T(2026, 9, 25, 7), draft_id=1, lines=[{'alias': al, 'qty': '1'}])
        w.price('PA', T(2026, 9, 30, 7), '50', 'CNY')               # last close before Golden Week
        for d in days(T(2026, 9, 1, 0), 40):
            w.price('CNY', d, '0.14', 'USD')
        self.assertTrue(m.holdings_at(w.c, T(2026, 10, 4, 7)).complete)
        self.assertFalse(m.holdings_at(w.c, T(2026, 10, 7, 7)).complete)

    def test_probe_readonly_wal_reader_needs_a_writable_directory(self):
        """HOLE (04 §3 'WAL + mode=ro', §4 'MCP 进程没有可写的数据库句柄'): a WAL reader must create/write -shm.
        With the host not running (no -shm/-wal on disk) and a read-only directory, mode=ro cannot even read.
        immutable=1 reads, but never sees later commits. A mode=ro reader in a writable dir creates -shm/-wal files."""
        d = tempfile.mkdtemp()
        p = os.path.join(d, 'x.db')
        c = m.init_db(p)
        c.execute('PRAGMA journal_mode=WAL')
        m.add_cash(c, 'CNY'); c.commit(); c.close()                      # last close: -wal/-shm removed
        self.assertEqual(os.listdir(d), ['x.db'])
        os.chmod(p, 0o444); os.chmod(d, 0o555)
        try:
            with self.assertRaises(sqlite3.OperationalError) as cm:
                m.connect_ro(p).execute('SELECT COUNT(*) FROM instrument').fetchone()
            print('\n[probe] mode=ro, read-only dir, WAL db, host not running ->', cm.exception)
            im = sqlite3.connect('file:%s?mode=ro&immutable=1' % p, uri=True)
            self.assertEqual(im.execute('SELECT COUNT(*) FROM instrument').fetchone()[0], 1)
        finally:
            os.chmod(d, 0o755)
        m.connect_ro(p).execute('SELECT COUNT(*) FROM instrument').fetchone()
        self.assertIn('x.db-shm', os.listdir(d))                         # the 'read-only' reader created a file

    def test_probe_foreign_keys_off_by_default(self):
        """AMBIG (candidate-1 §3 keys; 04 silent): SQLite foreign_keys is per-connection OFF; only a writer that
        remembers PRAGMA foreign_keys=ON gets FK checks."""
        c = sqlite3.connect(':memory:')
        c.executescript(m.read_text('schema.sql'))
        c.execute("INSERT INTO price_point VALUES(999,?,?,?,?,1)", (T(2026, 1, 1), T(2026, 1, 1), '1', 'USD'))   # dangling instrument


if __name__ == '__main__':
    unittest.main(verbosity=2)
