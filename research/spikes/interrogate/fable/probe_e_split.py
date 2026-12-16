"""Finding E: 04 §7 疑似拆股检测 = 「数量比是简单分数, 并且市值变化在 ±10% 以内」. A manual (screenshot) account has no new
quantity on the split day. model7 (§7 valuation rule).  Run: python3 probe_e_split.py"""
import sqlite3
from fractions import Fraction
from decimal import Decimal as D
import model7 as m

def suspected_corporate_action(h0, h1):
    """the rule exactly as 04 §7 states it"""
    if h0.qty == h1.qty or h0.usd is None or h1.usd is None:
        return None
    r = Fraction(h1.qty) / Fraction(h0.qty)
    simple = r.numerator <= 10 and r.denominator <= 10 and (r.numerator == 1 or r.denominator == 1 or r in (Fraction(3, 2), Fraction(2, 3)))
    return (r.numerator, r.denominator) if simple and abs(h1.usd - h0.usd) <= abs(h0.usd) / 10 else None

c = m.init_db(sqlite3.connect(':memory:'))
x = m.add_instrument(c, 'equity', 'NVDA', 'XNAS', 'US', 'USD')
man = m.add_account(c, '截图账户 (manual)'); con = m.add_account(c, 'IBKR', 2, 'u1')
a1 = m.add_alias(c, 'account', man, '英伟达'); m.bind(c, a1, x, m.T(2026, 12, 1), 'user')
a2 = m.add_alias(c, 'connector', 'ibkr', 'NVDA'); m.bind(c, a2, x, m.T(2026, 12, 1), 'connector', 2)
# screenshot uploaded 12-10: 100 sh @ 1200
m.add_capture(c, man, m.local(2026, 12, 10, 6), draft_id=1, lines=[{'alias': a1, 'qty': '100', 'price': ('1200', 'USD'), 'value': ('120000', 'USD')}])
# connector account: 100 sh before the split, 1000 after (10-for-1 effective before the 12-15 US session)
m.add_capture(c, con, m.local(2026, 12, 15, 7), lines=[{'alias': a2, 'qty': '100'}])
m.add_capture(c, con, m.local(2026, 12, 16, 7), lines=[{'alias': a2, 'qty': '1000'}])
m.add_price(c, x, m.T(2026, 12, 14, 21), m.T(2026, 12, 14, 21), '1200', 'USD')   # last pre-split close
m.add_price(c, x, m.T(2026, 12, 15, 21), m.T(2026, 12, 15, 21), '121', 'USD')    # first post-split close
va = m.holdings_at(c, m.day_cutoff(2026, 12, 15)); vb = m.holdings_at(c, m.day_cutoff(2026, 12, 16))
print('total 12-15 = %s   total 12-16 = %s   gaps 12-16 = %s' % (va.total_usd, vb.total_usd, vb.gaps))
ha = {h.account_id: h for h in va.holdings}; hb = {h.account_id: h for h in vb.holdings}
for acc, name in ((con, 'connector'), (man, 'manual   ')):
    rows = [(r['reason'], str(r.get('effect', r.get('local_price_effect')))) for r in m.diff(va, vb) if r.get('key', (None,))[0] == acc]
    print('%s account: qty %s -> %s  usd %s -> %s  changes=%s  suspected-corporate-action=%s' % (
        name, ha[acc].qty, hb[acc].qty, ha[acc].usd, hb[acc].usd, rows, suspected_corporate_action(ha[acc], hb[acc])))
