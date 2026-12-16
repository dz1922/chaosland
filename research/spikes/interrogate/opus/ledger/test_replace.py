"""04 §2: 三层触发器 = 拦 UPDATE、拦 DELETE、BEFORE INSERT 拦主键已存在的插入.
Does INSERT OR REPLACE that collides on a NON-PK UNIQUE key (capture UNIQUE(run_id, account_id))
still delete an existing capture?"""
import sqlite3, json
import model as m
c = m.init_db(':memory:', hardened=True)
# third layer for capture, exactly as 04 §2 words it: block an insert whose PRIMARY KEY already exists
c.execute("""CREATE TRIGGER capture_no_replace BEFORE INSERT ON capture
  WHEN EXISTS (SELECT 1 FROM capture WHERE id=NEW.id) BEGIN SELECT RAISE(ABORT,'append-only: no replace (capture)'); END""")
acc = m.add_account(c, 'Binance', connector_id=3, external_key='B1')
fail = m.add_capture(c, acc, '2026-12-16T07:00:05Z', status='failed', run_id=42,
                     error={'code': 'timeout', 'message': 'earn api timeout'})
print('before:', c.execute('SELECT id,status,run_id FROM capture').fetchall())
for label, sql in [('plain DELETE', 'DELETE FROM capture WHERE id=%d' % fail)]:
    try: c.execute(sql); print(label, '-> allowed')
    except sqlite3.DatabaseError as e: print(label, '-> blocked:', e)
c.execute("""INSERT OR REPLACE INTO capture(account_id,as_of,recorded_at,origin_kind,run_id,status,line_count)
             VALUES(?,?,?,'run',42,'ok',0)""", (acc, '2026-12-16T07:00:09Z', '2026-12-16T07:00:09Z'))
print('after INSERT OR REPLACE (new id, same run_id/account_id):', c.execute('SELECT id,status,run_id FROM capture').fetchall())
print('recursive_triggers =', c.execute('PRAGMA recursive_triggers').fetchone()[0])
c2 = m.init_db(':memory:', hardened=True); c2.execute('PRAGMA recursive_triggers=ON')
a2 = m.add_account(c2, 'Binance', connector_id=3, external_key='B1')
m.add_capture(c2, a2, '2026-12-16T07:00:05Z', status='failed', run_id=42, error={'code': 'timeout', 'message': 'x'})
try:
    c2.execute("""INSERT OR REPLACE INTO capture(account_id,as_of,recorded_at,origin_kind,run_id,status,line_count)
                  VALUES(?,?,?,'run',42,'ok',0)""", (a2, '2026-12-16T07:00:09Z', '2026-12-16T07:00:09Z'))
    print('with recursive_triggers=ON -> allowed')
except sqlite3.DatabaseError as e: print('with recursive_triggers=ON -> blocked:', e)
