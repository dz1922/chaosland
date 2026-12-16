# Finding 4: display currency selectable (04 §1 / intent); change effects are defined only in USD (04 §1 `Change`).
# User holds ONLY USD assets, display=CNY. Nothing in the portfolio changes; CNY/USD moves 7.20 -> 7.00.
import model as m
from decimal import Decimal
from model import T
conn = m.init_db(':memory:', hardened=True)
cny = m.add_cash(conn, 'CNY'); nvda = m.add_instrument(conn, 'equity', 'NVDA', 'XNAS', 'US', 'USD')
acc = m.add_account(conn, 'IBKR', connector_id=1, external_key='U1')
al = m.add_alias(conn, 'account', acc, 'NVDA'); m.bind(conn, al, nvda, T(2026,12,1))
for d, fx in ((15, '0.138888888888888889'), (16, '0.142857142857142857')):      # USD per 1 CNY  (7.20 -> 7.00 CNY/USD)
    m.add_price(conn, cny, T(2026,12,d,6), T(2026,12,d,6), fx, 'USD')
    m.add_price(conn, nvda, T(2026,12,d,6), T(2026,12,d,6), '100', 'USD')      # price unchanged
    m.add_capture(conn, acc, T(2026,12,d,7), lines=[{'alias': al, 'qty': '1000'}])
a, b = m.holdings_at(conn, T(2026,12,15,7)), m.holdings_at(conn, T(2026,12,16,7))
ch = m.diff(a, b)
da, db = m.to_display(conn, a.total_usd, 'CNY', T(2026,12,15,7)), m.to_display(conn, b.total_usd, 'CNY', T(2026,12,16,7))
print('change rows (USD):', ch, '| sum =', m.effects_sum(ch))
print('display total Dec15 =', round(da['amount'], 2), 'CNY ; Dec16 =', round(db['amount'], 2), 'CNY ; change shown to user =', round(db['amount'] - da['amount'], 2))
print('sum of listed effects converted to CNY at either day rate = 0 ; unexplained =', round(db['amount'] - da['amount'], 2))
