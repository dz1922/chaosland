"""Finding F: 03 C4 「同一账户再次上传截图时, 生成该账户的新快照」+ 一个账户要截多屏. Unmodified model.
Run: python3 probe_f_multipage.py"""
import sqlite3, sys
sys.path.insert(0, 'verify')
import model as m
c = m.init_db(sqlite3.connect(':memory:'))
cny = m.add_cash(c, 'CNY'); m.add_price(c, cny, m.T(2026, 12, 15, 6), m.T(2026, 12, 15, 6), '0.14', 'USD')
acc = m.add_account(c, '平安证券')
names = ['股票%02d' % i for i in range(1, 13)]                      # 12 holdings: 2 phone screens of 6 rows
al = {n: m.add_alias(c, 'account', acc, n) for n in names}
row = lambda n: {'alias': al[n], 'qty': '100', 'value': ('10000', 'CNY')}
m.add_capture(c, acc, m.T(2026, 12, 16, 2, 0), draft_id=1, lines=[row(n) for n in names[:6]])     # screen 1 confirmed
v1 = m.holdings_at(c, m.T(2026, 12, 16, 2, 1))
m.add_capture(c, acc, m.T(2026, 12, 16, 2, 3), draft_id=2, lines=[row(n) for n in names[6:]])     # screen 2 confirmed
v2 = m.holdings_at(c, m.T(2026, 12, 16, 2, 4))
print('after screen 1: %d rows, total USD %s' % (len(v1.holdings), v1.total_usd))
print('after screen 2: %d rows, total USD %s  (account really holds 12 rows / USD 16800)' % (len(v2.holdings), v2.total_usd))
ch = m.diff(v1, v2)
print('diff:', sorted((x['reason']) for x in ch), ' gaps:', v2.gaps)
# 2b rule "各行市值之和 ≈ 总市值, 偏差 > 0.5% 是错误" applied to screen 1 alone (app shows the account total 120000):
rows_sum, shown_total = 6 * 10000, 120000
print('screen-1 sum-vs-total deviation: %.1f%% -> %s' % (abs(rows_sum - shown_total) / shown_total * 100, 'ERROR (cannot be confirmed)' if abs(rows_sum - shown_total) / shown_total > 0.005 else 'ok'))
