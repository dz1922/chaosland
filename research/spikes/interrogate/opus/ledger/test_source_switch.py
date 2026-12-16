"""04 §7 估值口径: 截止日和 capture 同一天(dayTz)用 capture 自带价格/市值, 其余日期用报价.
04 §2: 拉取失败 -> 视图沿用上一份好的快照. Market closed on D (no new quote), capture fails on D.
(Assume finding-1 is fixed: capture as_of = slot 07:00:00 so it lands in its own day.)  dayTz = UTC here."""
import model as m
orig = m._value_line
def value_line_s7(qty, inst_id, cls, cap_as_of, rpa, rpc, rva, rvc, price_of, fx_of, thr, stale_gaps, alias_id):
    # implement 04 §7: same dayTz date as the cutoff -> broker number; otherwise quote
    same_day = cap_as_of[:10] == CUTOFF[0][:10]
    if same_day and (rva is not None or rpa is not None):
        return orig(qty, None, cls, cap_as_of, rpa, rpc, rva, rvc, price_of, fx_of, thr, stale_gaps, alias_id) | {'kind': 'reported'}
    return orig(qty, inst_id, cls, cap_as_of, None, None, None, None, price_of, fx_of, thr, stale_gaps, alias_id)
m._value_line = value_line_s7
CUTOFF = ['']
def view(cut):
    CUTOFF[0] = cut; return m.holdings_at(c, cut)
c = m.init_db(':memory:', hardened=True)
hk = m.add_instrument(c, 'equity', '9896', 'XHKG', 'HK', 'HKD'); hkd = m.add_cash(c, 'HKD')
acc = m.add_account(c, 'Futu', connector_id=2, external_key='F1')
al = m.add_alias(c, 'connector', 'futu', 'HK.09896'); m.bind(c, al, hk, '2026-12-01T00:00:00Z', by='connector', connector_id=2)
m.add_price(c, hkd, '2026-12-23T00:00:00Z', '2026-12-23T00:00:01Z', '0.1287', 'USD')
# Twelve Data close for 12-23 session (last session before Christmas holiday)
m.add_price(c, hk, '2026-12-23T08:10:00Z', '2026-12-23T08:15:00Z', '101.40', 'HKD', connector_id=5)
# 12-24 07:00 broker capture: broker marks at its own last price 101.30
m.add_capture(c, acc, '2026-12-24T07:00:00Z', lines=[{'alias': al, 'qty': '2000', 'price': ('101.30', 'HKD'), 'value': ('202600', 'HKD')}])
# 12-25 07:00: HK closed (Christmas), OpenD down -> capture failed; no new quote exists
m.add_capture(c, acc, '2026-12-25T07:00:00Z', status='failed', error={'code': 'conn', 'message': 'OpenD unreachable'})
a, b = view('2026-12-24T07:00:00Z'), view('2026-12-25T07:00:00Z')
print('12-24 total', a.total_usd, a.holdings[0].valuation['kind'], '| 12-25 total', b.total_usd, b.holdings[0].valuation['kind'])
for x in m.diff(a, b):
    print('  change:', {k: (str(v) if not isinstance(v, (str, tuple)) else v) for k, v in x.items()})
print('effects sum', m.effects_sum(m.diff(a, b)), '== total change', b.total_usd - a.total_usd)
