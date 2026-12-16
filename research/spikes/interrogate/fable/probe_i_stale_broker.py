"""Finding: capture.asOf = 拉取时间 (04 §7), 但 SnapTrade Daily 返回的是缓存 (文档: cached, refreshed once per day; 连接失效后不再提供新数据).
model7, and the favourable reading asOf == 07:00:00 so the 「capture 当天用券商自己的数」 rule applies.
Run: python3 probe_i_stale_broker.py"""
import sqlite3
import model7 as m
c = m.init_db(sqlite3.connect(':memory:'))
x = m.add_instrument(c, 'equity', 'AAPL', 'XNAS', 'US', 'USD')
acc = m.add_account(c, 'SnapTrade/券商', 2, 'u1')
al = m.add_alias(c, 'connector', 'snaptrade', 'AAPL'); m.bind(c, al, x, m.T(2026, 12, 1), 'connector', 2)
# broker connection breaks after 12-07; SnapTrade keeps answering 200 with the cache synced on 12-07 (100 sh @ 200).
# Meanwhile the user sold everything on 12-08 and the price fell every day.
for d in range(7, 17):
    m.add_capture(c, acc, m.local(2026, 12, d, 7), lines=[{'alias': al, 'qty': '100', 'price': ('200', 'USD'), 'value': ('20000', 'USD')}])
    m.add_price(c, x, m.T(2026, 12, d - 1, 21), m.T(2026, 12, d - 1, 21), str(200 - 5 * (d - 7)), 'USD')
for d in (8, 12, 16):
    v = m.holdings_at(c, m.day_cutoff(2026, 12, d)); h = v.holdings[0]
    print('12-%02d: total=%s valuation=%s (latest quote=%s) gaps=%s complete=%s' % (d, v.total_usd, h.valuation['kind'], 200 - 5 * (d - 7), v.gaps, v.complete))
print('real data time of every capture after 12-07: 2026-12-07 (sync_status.positions); capture.as_of stored:',
      [r[0] for r in c.execute('SELECT as_of FROM capture ORDER BY id DESC LIMIT 2')])
