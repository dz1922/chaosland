# Finding 1: 04 §2 "BEFORE INSERT 拦主键已存在的插入" only guards the PK.
# INSERT OR REPLACE also resolves conflicts on any other UNIQUE (capture: UNIQUE(run_id,account_id), UNIQUE(draft_id), UNIQUE(supersedes)).
import sqlite3
import model as m
conn = m.init_db(':memory:', hardened=True)          # schema.sql + hardening.sql (the doc's three layers)
conn.execute('PRAGMA foreign_keys=ON')
acc = m.add_account(conn, 'IBKR', connector_id=1, external_key='U1')
# 07:00 run: the connector FAILED
cid = conn.execute("""INSERT INTO capture(account_id,as_of,recorded_at,origin_kind,run_id,status,error_json,line_count)
 VALUES(?,?,?,?,?,?,?,0)""", (acc, '2026-12-15T07:00:00Z', '2026-12-15T07:00:00Z', 'run', 42, 'failed', '{"code":"timeout","message":"x"}')).lastrowid
print('before:', conn.execute('SELECT id,status,error_json FROM capture').fetchall())
# plain UPDATE / DELETE are blocked (layer 1+2):
for sql in ("UPDATE capture SET status='ok'", "DELETE FROM capture"):
    try: conn.execute(sql); print('NOT BLOCKED', sql)
    except sqlite3.DatabaseError as e: print('blocked:', sql, '->', e)
# INSERT OR REPLACE with same (run_id, account_id) but a different primary key (hardening only checks the PK):
conn.execute("""INSERT OR REPLACE INTO capture(account_id,as_of,recorded_at,origin_kind,run_id,status,line_count)
 VALUES(?,?,?,?,?,?,0)""", (acc, '2026-12-15T07:00:00Z', '2026-12-16T12:00:00Z', 'run', 42, 'ok'))
print('after :', conn.execute('SELECT id,status,error_json,recorded_at FROM capture').fetchall())
