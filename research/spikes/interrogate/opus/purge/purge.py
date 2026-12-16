"""04 §3 删除: purge an account's rows in one transaction (append-only triggers lifted by a grant).
Check whether the account's data is still readable in the db file / WAL / backups afterwards."""
import sqlite3, sys, os
secure = sys.argv[1] == 'secure'
db = 'ledger-%s.db' % sys.argv[1]
c = sqlite3.connect(db, isolation_level=None)
c.execute('PRAGMA journal_mode=WAL')
if secure: c.execute('PRAGMA secure_delete=ON')
c.execute('CREATE TABLE capture(id INTEGER PRIMARY KEY, account_id INT, label TEXT, payload TEXT)')
c.execute('CREATE TABLE purge_grant(account_id INT)')
c.execute("""CREATE TRIGGER capture_ao_d BEFORE DELETE ON capture
  WHEN NOT EXISTS (SELECT 1 FROM purge_grant WHERE account_id=OLD.account_id)
  BEGIN SELECT RAISE(ABORT,'append-only'); END""")
c.execute('BEGIN')
for i in range(200):
    c.execute('INSERT INTO capture(account_id,label,payload) VALUES(?,?,?)', (7, 'PINGAN-ACCT-6222', 'qty=2000 MINISO'))
    c.execute('INSERT INTO capture(account_id,label,payload) VALUES(?,?,?)', (8, 'other', 'x' * 15))
c.execute('COMMIT')
c.execute('PRAGMA wal_checkpoint(TRUNCATE)')
# daily backup (04 §3: online backup API into backups/)
b = sqlite3.connect('backup-%s.db' % sys.argv[1]); c.backup(b); b.close()
# purge: grant, delete, drop grant, in one transaction
c.execute('BEGIN'); c.execute('INSERT INTO purge_grant VALUES(7)')
c.execute('DELETE FROM capture WHERE account_id=7'); c.execute('DELETE FROM purge_grant'); c.execute('COMMIT')
print('rows for account 7 via SQL:', c.execute('SELECT count(*) FROM capture WHERE account_id=7').fetchone()[0])
def hits(p):
    return open(p, 'rb').read().count(b'PINGAN-ACCT-6222') if os.path.exists(p) else 'absent'
print('db  file hits:', hits(db), '| wal hits:', hits(db + '-wal'))
c.execute('PRAGMA wal_checkpoint(TRUNCATE)')
print('after checkpoint -> db hits:', hits(db), '| wal hits:', hits(db + '-wal'), '| backup hits:', hits('backup-%s.db' % sys.argv[1]))
