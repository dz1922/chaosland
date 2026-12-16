import sqlite3, sys, os
mode = sys.argv[1]; db = 'fl-%s.db' % mode
for p in (db, db + '-wal', db + '-shm'):
    if os.path.exists(p): os.remove(p)
c = sqlite3.connect(db, isolation_level=None); c.execute('PRAGMA journal_mode=WAL')
if mode == 'secure': c.execute('PRAGMA secure_delete=ON')
c.execute('CREATE TABLE capture(id INTEGER PRIMARY KEY, account_id INT, payload TEXT)')
c.execute('BEGIN')
for i in range(300): c.execute('INSERT INTO capture(account_id,payload) VALUES(7,?)', ('PINGAN-ACCT-6222 qty=2000 MINISO',))
for i in range(300): c.execute('INSERT INTO capture(account_id,payload) VALUES(8,?)', ('other-account-row-xxxxxxxxxxxxxxxx',))
c.execute('COMMIT'); c.execute('PRAGMA wal_checkpoint(TRUNCATE)')
c.execute('DELETE FROM capture WHERE account_id=7'); c.execute('PRAGMA wal_checkpoint(TRUNCATE)')
n = open(db, 'rb').read().count(b'PINGAN-ACCT-6222')
print(mode, 'sql rows:', c.execute('SELECT count(*) FROM capture WHERE account_id=7').fetchone()[0],
      '| freelist pages:', c.execute('PRAGMA freelist_count').fetchone()[0], '| raw bytes hits in db file:', n)
