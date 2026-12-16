"""Finding G: 04 §2 三层触发器 = 拦 UPDATE / 拦 DELETE / BEFORE INSERT 拦「主键已存在」的插入.
REPLACE that conflicts on a NON-primary UNIQUE key deletes the old row; none of the three layers fires.
Hardened schema (verify/schema.sql + hardening.sql), foreign_keys=ON.  Run: python3 probe_g_replace.py"""
import sqlite3, sys
sys.path.insert(0, 'verify')
import model as m
c = m.init_db(sqlite3.connect(':memory:'), hardened=True)
print('sqlite', sqlite3.sqlite_version, 'foreign_keys =', c.execute('PRAGMA foreign_keys').fetchone()[0])
x = m.add_instrument(c, 'equity', 'AAPL', 'XNAS', 'US', 'USD')
acc = m.add_account(c, 'IBKR', 2, 'u1')
al = m.add_alias(c, 'connector', 'ibkr', 'AAPL'); m.bind(c, al, x, m.T(2026, 12, 1), 'connector', 2)
m.add_price(c, x, m.T(2026, 12, 14, 21), m.T(2026, 12, 14, 21), '200', 'USD')
m.add_price(c, x, m.T(2026, 12, 15, 21), m.T(2026, 12, 15, 21), '200', 'USD')
m.add_capture(c, acc, m.T(2026, 12, 15, 7), run_id=1, lines=[{'alias': al, 'qty': '100'}])
fail = m.add_capture(c, acc, m.T(2026, 12, 16, 7), run_id=2, status='failed', error={'code': 'timeout', 'message': 'x'})
show = lambda tag: print(tag, c.execute('SELECT id, run_id, status, line_count FROM capture ORDER BY id').fetchall(),
                         '| view:', [(str(h.qty)) for h in m.holdings_at(c, m.T(2026, 12, 16, 8)).holdings],
                         'total', m.holdings_at(c, m.T(2026, 12, 16, 8)).total_usd,
                         'gaps', [g['kind'] for g in m.holdings_at(c, m.T(2026, 12, 16, 8)).gaps])
show('before :')
for stmt in ("UPDATE capture SET status='ok', error_json=NULL WHERE id=%d" % fail, "DELETE FROM capture WHERE id=%d" % fail):
    try: c.execute(stmt); print('NOT BLOCKED', stmt)
    except sqlite3.DatabaseError as e: print('blocked:', stmt, '->', e)
# new primary key, same UNIQUE(run_id, account_id) as the failed capture:
c.execute("INSERT OR REPLACE INTO capture(account_id,as_of,recorded_at,origin_kind,run_id,status,line_count) VALUES(?,?,?,?,?,?,0)",
          (acc, m.T(2026, 12, 16, 7), m.T(2026, 12, 16, 7, 1), 'run', 2, 'ok'))
show('after  :')
