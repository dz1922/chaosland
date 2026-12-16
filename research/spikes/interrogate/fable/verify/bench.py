"""Benchmark holdings_at on a synthetic year in an ON-DISK sqlite file, opened mode=ro + query_only=1.

  python3 bench.py [--keep] [--db PATH]

Shape (04 §3 quotes 12 accounts, 3,361 captures, 68k lines, 72k price points):
 12 accounts (9 connector daily + 3 manual ~40 uploads), ~21 lines each (~250/day), CNY/HKD/USD equities + crypto.
"""
import argparse
import os
import platform
import random
import statistics
import sqlite3
import sys
import tempfile
import time

import model as m
from model import T, shift, iso, parse
from datetime import datetime, timedelta

YEAR0 = datetime(2025, 1, 1)
NDAYS = 365
LINES_PER_ACCOUNT = 21


def build(path, seed=7):
    rnd = random.Random(seed)
    if os.path.exists(path):
        os.remove(path)
    conn = m.init_db(path)
    conn.execute('PRAGMA journal_mode=WAL')
    conn.execute('PRAGMA synchronous=OFF')
    ins = lambda *a: m.add_instrument(conn, *a)
    us = [ins('equity', 'U%03d' % i, 'XNAS', 'US', 'USD') for i in range(90)]
    hk = [ins('equity', '%04d' % i, 'XHKG', 'HK', 'HKD') for i in range(75)]
    cn = [ins('equity', '6%05d' % i, 'XSHG', 'CN', 'CNY') for i in range(75)]
    crypto = [ins('crypto', 'C%02d' % i, None, 'CRYPTO', 'USD') for i in range(20)]
    cash = {c: m.add_cash(conn, c) for c in ('CNY', 'HKD', 'EUR', 'USDT')}
    usd_cash_line = m.add_cash(conn, 'JPY')            # extra cash instrument, never priced (display ccy hole)

    # accounts
    spec = [('us1', 'conn', us, 0), ('us2', 'conn', us, 21), ('us3', 'conn', us, 42), ('us4m', 'manual', us, 63),
            ('hk1', 'conn', hk, 0), ('hk2', 'conn', hk, 21), ('hk3m', 'manual', hk, 42),
            ('cn1', 'conn', cn, 0), ('cn2', 'conn', cn, 21), ('cn3m', 'manual', cn, 42),
            ('cr1', 'conn', crypto, 0), ('cr2', 'conn', crypto, 0)]
    accounts = []
    for i, (label, kind, pool, off) in enumerate(spec):
        acc = m.add_account(conn, label, 2 if kind == 'conn' else None, label if kind == 'conn' else None)
        lines = []
        for j in range(LINES_PER_ACCOUNT):
            if label.startswith('cr'):
                inst = pool[j % 10 + (0 if label == 'cr1' else 10)] if j < 20 else cash['USDT']
                bucket = 'spot' if j < 10 else 'earn'
                inst = pool[(j % 10) + (0 if label == 'cr1' else 10)] if j < 20 else cash['USDT']
            else:
                inst, bucket = pool[off + j], ''
            al = conn.execute('INSERT INTO alias(scope_kind,scope_ref,raw_key,raw_name) VALUES(?,?,?,?)',
                              ('account', str(acc), '%d:%s' % (j, bucket), 'n%d' % j)).lastrowid
            m.bind(conn, al, inst, T(2024, 12, 31))
            lines.append((al, bucket, inst))
        accounts.append((acc, kind, lines, label))

    # prices: equities weekdays at 21:00 (market close), crypto/fx daily 07:00
    pp = []
    price = {}
    for inst in us + hk + cn:
        price[inst] = rnd.uniform(5, 500)
    for inst in crypto:
        price[inst] = rnd.uniform(1, 70000)
    ccy_of = {**{i: 'USD' for i in us}, **{i: 'HKD' for i in hk}, **{i: 'CNY' for i in cn}, **{i: 'USD' for i in crypto}}
    fx = {'CNY': 0.14, 'HKD': 0.128, 'EUR': 1.08, 'USDT': 1.0}
    for d in range(NDAYS):
        day = YEAR0 + timedelta(days=d)
        weekday = day.weekday() < 5
        for inst in us + hk + cn:
            price[inst] *= 1 + rnd.gauss(0, 0.012)
            if weekday:
                at = iso(day.replace(hour=21))
                pp.append((inst, at, iso(day + timedelta(days=1, hours=7)), '%.4f' % price[inst], ccy_of[inst], 1))
        for inst in crypto:
            price[inst] *= 1 + rnd.gauss(0, 0.03)
            at = iso(day.replace(hour=7))
            pp.append((inst, at, at, '%.6f' % price[inst], 'USD', 1))
        for c, cid in cash.items():
            fx[c] *= 1 + rnd.gauss(0, 0.002)
            at = iso(day.replace(hour=0))
            pp.append((cid, at, at, '%.6f' % fx[c], 'USD', 1))
    conn.executemany('INSERT INTO price_point VALUES(?,?,?,?,?,?)', pp)

    # captures
    ncap = nline = 0
    runseq = 0
    for acc, kind, lines, label in accounts:
        qty = {l[0]: rnd.randint(1, 5000) for l in lines}
        days_ = range(NDAYS) if kind == 'conn' else sorted(rnd.sample(range(NDAYS), 40))
        for d in days_:
            at = iso((YEAR0 + timedelta(days=d)).replace(hour=7))
            if rnd.random() < 0.05:
                qty[rnd.choice(lines)[0]] = rnd.randint(1, 5000)
            runseq += 1
            if kind == 'conn':
                cid = conn.execute('INSERT INTO capture(account_id,as_of,recorded_at,origin_kind,run_id,status) VALUES(?,?,?,?,?,?)',
                                   (acc, at, at, 'run', runseq, 'ok')).lastrowid
            else:
                cid = conn.execute('INSERT INTO capture(account_id,as_of,recorded_at,origin_kind,draft_id,status) VALUES(?,?,?,?,?,?)',
                                   (acc, at, at, 'import', runseq, 'ok')).lastrowid
            rows = []
            for n, (al, bucket, inst) in enumerate(lines, 1):
                rep = (None, None, None, None)
                if not label.startswith('cr'):
                    p = price[inst] if False else 100.0
                    rep = ('%.2f' % p, ccy_of[inst], '%.2f' % (p * qty[al]), ccy_of[inst])
                rows.append((cid, n, al, bucket, str(qty[al]), None, None, None, rep[0], rep[1], rep[2], rep[3]))
            conn.executemany('INSERT INTO position_line VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', rows)
            ncap += 1; nline += len(rows)
    conn.commit()
    conn.execute('PRAGMA wal_checkpoint(TRUNCATE)')
    conn.close()
    return {'instruments': len(us + hk + cn + crypto) + len(cash) + 1, 'captures': ncap, 'lines': nline, 'price_points': len(pp)}


def pct(xs, q):
    xs = sorted(xs)
    return xs[min(len(xs) - 1, int(round(q * (len(xs) - 1))))]


def evict(path):
    for f in (path, path + '-wal', path + '-shm'):
        if os.path.exists(f):
            fd = os.open(f, os.O_RDONLY)
            try:
                os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED)
            finally:
                os.close(fd)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--db', default=None)
    ap.add_argument('--keep', action='store_true')
    args = ap.parse_args()
    d = tempfile.mkdtemp(prefix='bench-domain-', dir=os.path.dirname(os.path.abspath(__file__)))
    path = args.db or os.path.join(d, 'bench.db')
    t0 = time.time()
    stats = build(path)
    print('built in %.1fs: %s, file %.1f MB' % (time.time() - t0, stats, os.path.getsize(path) / 1e6))

    rnd = random.Random(99)
    cutoffs = []
    for _ in range(300):
        day = YEAR0 + timedelta(days=rnd.randint(1, NDAYS - 1), hours=rnd.randint(7, 30), minutes=rnd.randint(0, 59))
        cutoffs.append(iso(day))
    # sanity: one real view
    ro = m.connect_ro(path)
    v = m.holdings_at(ro, cutoffs[0])
    print('sanity view @%s: %d holdings, total %.2f, gaps %d (%s)' % (
        cutoffs[0], len(v.holdings), v.total_usd, len(v.gaps), sorted({g['kind'] for g in v.gaps})))

    def run(label, kafn=None):
        samples, per_rep = [], []
        for rep in range(5):
            rs = []
            for c in cutoffs:
                ka = kafn(c) if kafn else None
                t = time.perf_counter()
                m.holdings_at(ro, c, ka)
                rs.append((time.perf_counter() - t) * 1000)
            per_rep.append(statistics.median(rs)); samples += rs
        print('%-34s n=%d  median %.2f ms   p95 %.2f ms   max %.2f ms   (per-rep medians %s)' % (
            label, len(samples), statistics.median(samples), pct(samples, .95), max(samples),
            ', '.join('%.2f' % x for x in per_rep)))
        return samples

    run('known_at=None (history browse)')
    run('known_at pinned (cutoff+1h)', lambda c: shift(c, seconds=3600))
    run('known_at pinned (=cutoff+30d)', lambda c: shift(c, days=30))

    # cold-ish: reopen the connection; also drop the file's pages from the OS page cache
    firsts, seconds_ = [], []
    for i in range(7):
        ro.close()
        evict(path)
        t = time.perf_counter()
        ro = m.connect_ro(path)
        t_open = (time.perf_counter() - t) * 1000
        t = time.perf_counter()
        m.holdings_at(ro, cutoffs[i])
        firsts.append((time.perf_counter() - t) * 1000)
        t = time.perf_counter()
        m.holdings_at(ro, cutoffs[i + 10])
        seconds_.append((time.perf_counter() - t) * 1000)
    print('cold-ish (fresh connection + posix_fadvise DONTNEED on db): first query median %.1f ms  max %.1f ms; '
          'second query median %.1f ms  (n=7; open itself ~%.2f ms)' % (
              statistics.median(firsts), max(firsts), statistics.median(seconds_), t_open))
    firsts2 = []
    for i in range(7):
        ro.close()
        ro = m.connect_ro(path)                       # OS cache warm, SQLite cache cold
        t = time.perf_counter()
        m.holdings_at(ro, cutoffs[i + 20])
        firsts2.append((time.perf_counter() - t) * 1000)
    print('reopen, OS page cache warm: first query median %.1f ms  max %.1f ms' % (statistics.median(firsts2), max(firsts2)))

    # warm-up curve after eviction, and the cost of pre-reading the whole file sequentially
    ro.close(); evict(path)
    ro = m.connect_ro(path)
    curve = []
    for i in range(8):
        t = time.perf_counter(); m.holdings_at(ro, cutoffs[40 + i]); curve.append((time.perf_counter() - t) * 1000)
    print('cold warm-up curve, 8 consecutive different dates after evict (ms): ' + ', '.join('%.0f' % x for x in curve))
    ro.close(); evict(path)
    t = time.perf_counter()
    with open(path, 'rb') as f:
        while f.read(1 << 20):
            pass
    t_seq = (time.perf_counter() - t) * 1000
    ro = m.connect_ro(path)
    t = time.perf_counter(); m.holdings_at(ro, cutoffs[60]); t_after = (time.perf_counter() - t) * 1000
    print('sequential pre-read of whole db (%.1f MB) after evict: %.0f ms; first query afterwards %.1f ms' % (
        os.path.getsize(path) / 1e6, t_seq, t_after))

    # where does the time go
    import cProfile, pstats, io
    pr = cProfile.Profile(); pr.enable()
    for c in cutoffs[:100]:
        m.holdings_at(ro, c)
    pr.disable()
    s = io.StringIO(); pstats.Stats(pr, stream=s).sort_stats('cumulative').print_stats(6)
    print('\n'.join(l for l in s.getvalue().splitlines() if l.strip())[:1400])

    print('\nmachine: %s | python %s | sqlite %s | cpus %d | fs/disk: see df | tmp dir on %s' % (
        platform.platform(), platform.python_version(), sqlite3.sqlite_version, os.cpu_count(), os.path.dirname(path)))
    ro.close()
    if not args.keep and not args.db:
        import shutil
        shutil.rmtree(d)


if __name__ == '__main__':
    main()
