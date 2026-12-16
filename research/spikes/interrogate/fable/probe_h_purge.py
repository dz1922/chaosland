"""Finding H: 04 §3 「清除账户」= 放行 DELETE + 删截图文件; 备份 = backups/ 里 7 份日备份 + 每月 1 号月备份.
Run: python3 probe_h_purge.py"""
import os, shutil, sqlite3, tempfile
d = tempfile.mkdtemp(dir='.'); db = os.path.join(d, 'chaosland.db'); os.mkdir(os.path.join(d, 'backups'))
c = sqlite3.connect(db); c.execute('PRAGMA journal_mode=WAL')
print('sqlite', sqlite3.sqlite_version, 'secure_delete default =', c.execute('PRAGMA secure_delete').fetchone()[0])
c.execute('CREATE TABLE account(id INTEGER PRIMARY KEY, label TEXT, masked_number TEXT)')
c.execute('CREATE TABLE position_line(capture_id, line_no, raw_name TEXT, qty TEXT, PRIMARY KEY(capture_id, line_no)) WITHOUT ROWID')
c.execute("INSERT INTO account VALUES(1,'PINGAN-SECRET-ACCOUNT','**0000')")
c.executemany('INSERT INTO position_line VALUES(?,?,?,?)', [(i, 1, 'SECRET-HOLDING-%04d' % i, '100') for i in range(2000)])
c.commit()
b = sqlite3.connect(os.path.join(d, 'backups', '2026-12-16.db')); c.backup(b); b.close()    # the daily 07:00 online backup
# purge: grant -> DELETE -> commit (the design), then a full checkpoint for good measure
c.execute('DELETE FROM position_line'); c.execute('DELETE FROM account'); c.commit()
c.execute('PRAGMA wal_checkpoint(TRUNCATE)')
print('rows left after purge:', c.execute('SELECT (SELECT COUNT(*) FROM account)+(SELECT COUNT(*) FROM position_line)').fetchone()[0])
c.close()
for root, _, files in os.walk(d):
    for f in sorted(files):
        data = open(os.path.join(root, f), 'rb').read()
        print('%-40s %8d bytes  SECRET-HOLDING x%d  PINGAN-SECRET-ACCOUNT x%d' % (os.path.relpath(os.path.join(root, f), d), len(data), data.count(b'SECRET-HOLDING'), data.count(b'PINGAN-SECRET-ACCOUNT')))
shutil.rmtree(d)
