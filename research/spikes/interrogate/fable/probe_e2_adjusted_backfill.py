"""Finding E (part 2): 04 §7 「重新绑定后, 自动补拉新证券的历史价格」. Twelve Data time_series default adjust=splits.
Run: python3 probe_e2_adjusted_backfill.py"""
import sqlite3
import model7 as m
c = m.init_db(sqlite3.connect(':memory:'))
wrong = m.add_instrument(c, 'equity', 'NVDL', 'XNAS', 'US', 'USD'); nvda = m.add_instrument(c, 'equity', 'NVDA', 'XNAS', 'US', 'USD')
acc = m.add_account(c, '截图账户'); al = m.add_alias(c, 'account', acc, '英伟达'); m.bind(c, al, wrong, m.T(2026, 11, 1), 'user')
m.add_capture(c, acc, m.local(2026, 11, 2, 6), draft_id=1, lines=[{'alias': al, 'qty': '100', 'price': ('1200', 'USD'), 'value': ('120000', 'USD')}])
# 12-01: 10-for-1 split. 12-10: user uploads a new screenshot (1000 sh) and fixes the binding -> history backfill.
m.add_capture(c, acc, m.local(2026, 12, 10, 6), draft_id=2, lines=[{'alias': al, 'qty': '1000', 'price': ('121', 'USD'), 'value': ('121000', 'USD')}])
m.bind(c, al, nvda, m.T(2026, 12, 10, 3), 'user')
for d in range(2, 30):     # backfilled November history as Twelve Data returns it by default: split-adjusted (1200 -> 120)
    m.add_price(c, nvda, m.T(2026, 11, d, 21), m.T(2026, 12, 10, 3), '120', 'USD')
v = m.holdings_at(c, m.day_cutoff(2026, 11, 20)); h = v.holdings[0]
print('「11-20 持仓」: qty=%s price=%s usd=%s kind=%s gaps=%s   (true value that day: 100 x 1200 = 120000)' % (h.qty, h.valuation['unit_price'], h.usd, h.valuation['kind'], v.gaps))
