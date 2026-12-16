# Finding 5: 04 §7 "内部用全精度 Decimal，只在显示时舍入到 2 位小数，所以求和是精确的" vs intent "effects sum to total change".
# Run the model's diff on random 20-holding portfolios (price+fx+qty moves) and compare what the screen would show.
import random
from decimal import Decimal, ROUND_HALF_EVEN
import model as m
from model import T
q2 = lambda x: Decimal(x).quantize(Decimal('0.01'), ROUND_HALF_EVEN)
random.seed(7)
bad = 0; N = 200; ex = None
for t in range(N):
    conn = m.init_db(':memory:', hardened=True)
    hkd = m.add_cash(conn, 'HKD'); acc = m.add_account(conn, 'A', connector_id=1, external_key='k')
    for d, fx in ((15, '0.12831'), (16, '0.12845')):
        m.add_price(conn, hkd, T(2026,12,d,6), T(2026,12,d,6), fx, 'USD')
    rows = {15: [], 16: []}
    for i in range(20):
        ins = m.add_instrument(conn, 'equity', 'S%d'%i, 'XHKG', 'HK', 'HKD'); al = m.add_alias(conn, 'account', acc, 'S%d'%i); m.bind(conn, al, ins, T(2026,12,1))
        q = random.randint(100, 5000); p0 = Decimal(random.randint(1000, 90000))/100; p1 = p0 + Decimal(random.randint(-300, 300))/100
        for d, p in ((15, p0), (16, p1)):
            m.add_price(conn, ins, T(2026,12,d,6), T(2026,12,d,6), str(p), 'HKD'); rows[d].append({'alias': al, 'qty': str(q)})
    for d in (15, 16): m.add_capture(conn, acc, T(2026,12,d,7), lines=rows[d])
    a, b = m.holdings_at(conn, T(2026,12,15,7)), m.holdings_at(conn, T(2026,12,16,7)); ch = m.diff(a, b)
    shown = []
    for c in ch:
        shown += [c['effect']] if 'effect' in c and c['reason'] != 'price' else [c['local_price_effect'], c['fx_effect']]
    assert m.effects_sum(ch) == b.total_usd - a.total_usd                    # internal identity holds exactly
    s_shown, t_shown = sum(q2(x) for x in shown), q2(b.total_usd - a.total_usd)
    if s_shown != t_shown:
        bad += 1; ex = ex or (s_shown, t_shown)
print('days where sum(displayed effects) != displayed total change: %d / %d ; first example: sum of rows=%s, total=%s' % (bad, N, *(ex or ('-', '-'))))
