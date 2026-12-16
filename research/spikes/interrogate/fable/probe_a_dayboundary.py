"""Finding A: 04 §5/§7 「D 日持仓」截止时刻 = D 日 07:00, 而 capture.asOf = 拉取时间 (04 §7 估值口径).
Run: python3 probe_a_dayboundary.py"""
import sqlite3
import model7 as m

def world(pull_h, pull_mi, pull_s):
    c = m.init_db(sqlite3.connect(':memory:'))
    aapl = m.add_instrument(c, 'equity', 'AAPL', 'XNAS', 'US', 'USD')
    acc = m.add_account(c, 'IBKR', 2, 'u1')
    al = m.add_alias(c, 'connector', 'ibkr', 'AAPL')
    m.bind(c, al, aapl, m.T(2026, 12, 1), 'connector', 2)
    # US closes (21:00Z): Fri 12-11, Mon 12-14, Tue 12-15
    for (d, px) in ((11, '190'), (14, '195'), (15, '200')):
        m.add_price(c, aapl, m.T(2026, 12, d, 21), m.T(2026, 12, d, 21, 5), px, 'USD')
    # daily run: one capture per local day, asOf = pull time. Night of 12-15 (US session) the user buys 20 more.
    caps = {}
    for (d, qty, px) in ((14, '10', '190'), (15, '10', '195'), (16, '30', '200')):
        t = m.local(2026, 12, d, pull_h, pull_mi, pull_s)
        v = str(int(qty) * int(px))
        caps[d] = m.add_capture(c, acc, t, lines=[{'alias': al, 'qty': qty, 'price': (px, 'USD'), 'value': (v, 'USD')}])
    return c, caps

def show(title, pull):
    c, caps = world(*pull)
    print('==', title, '| capture ids by local day:', caps)
    views = {}
    for d in (14, 15, 16):
        cutoff = m.day_cutoff(2026, 12, d)            # D 日 07:00:00 dayTz
        v = views[d] = m.holdings_at(c, cutoff)
        h = v.holdings[0] if v.holdings else None
        print('  「12-%d 持仓」cutoff=%s  effective capture=%s  qty=%s  valuation=%s  total=%s  gaps=%s' % (
            d, cutoff, v.accounts[1]['capture'], h.qty if h else None, h.valuation['kind'] if h else None,
            v.total_usd, [g['kind'] for g in v.gaps]))
    ch = m.diff(views[15], views[16])
    print('  每日变化 12-16 =', [(x['reason'], str(x.get('effect', x.get('local_price_effect')))) for x in ch])
    print('  12-16 的快照里实际是 qty=30; 「12-16 持仓」给出 qty=%s' % views[16].holdings[0].qty)

show('准点运行, 07:00:04 拉到数据', (7, 0, 4))
show('合盖睡眠, 09:40 唤醒后补跑', (9, 40, 0))
show('对照: asOf 恰好等于 07:00:00', (7, 0, 0))
