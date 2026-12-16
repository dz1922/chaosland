"""Finding B: 显示币种下, 每日变化各项之和 != 总额变化. Uses the UNMODIFIED executable model (verify/model.py).
Run: python3 probe_b_display.py"""
import sqlite3, sys, decimal
sys.path.insert(0, 'verify')
import model as m
from decimal import Decimal as D, localcontext

c = m.init_db(sqlite3.connect(':memory:'))
aapl = m.add_instrument(c, 'equity', 'AAPL', 'XNAS', 'US', 'USD')
cny = m.add_cash(c, 'CNY')
acc = m.add_account(c, 'IBKR', 2, 'u1')
al = m.add_alias(c, 'connector', 'ibkr', 'AAPL'); m.bind(c, al, aapl, m.T(2026, 12, 1), 'connector', 2)
for d in (15, 16):
    m.add_capture(c, acc, m.T(2026, 12, d, 7), lines=[{'alias': al, 'qty': '100'}])
    m.add_price(c, aapl, m.T(2026, 12, d, 6), m.T(2026, 12, d, 6), '200.00', 'USD')      # AAPL flat
m.add_price(c, cny, m.T(2026, 12, 15, 6), m.T(2026, 12, 15, 6), '0.1400', 'USD')          # 1 CNY = 0.1400 USD
m.add_price(c, cny, m.T(2026, 12, 16, 6), m.T(2026, 12, 16, 6), '0.1386', 'USD')          # CNY weakens 1%

a = m.holdings_at(c, m.T(2026, 12, 15, 7, 30)); b = m.holdings_at(c, m.T(2026, 12, 16, 7, 30))
ch = m.diff(a, b)
da = m.to_display(c, a.total_usd, 'CNY', a.cutoff); db = m.to_display(c, b.total_usd, 'CNY', b.cutoff)
print('USD  total: %s -> %s   changes=%s   effects_sum=%s' % (a.total_usd, b.total_usd, ch, m.effects_sum(ch)))
print('CNY  total: %s -> %s' % (da['amount'], db['amount']))
print('CNY  total change shown to the user :', db['amount'] - da['amount'])
print('CNY  sum of Change rows (none exist):', D(0))
print('unexplained residual (CNY)          :', db['amount'] - da['amount'])
try:
    with localcontext(m.EXACT):
        a.total_usd / D('0.1386')
except decimal.Inexact as e:
    print('exact USD->CNY conversion in the model\'s EXACT context raises:', type(e).__name__)
