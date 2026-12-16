# Finding 3: C10/04 §5: "D 日持仓 = D 日 07:00 的那份快照, 截止时刻 = D 日 07:00"; catch-up after sleep captures at wake time.
# Mac asleep at 07:00 on Dec 16, wakes 09:30 -> catch-up run writes capture as_of=09:30 (fetch time; "capture 的时间是拉取时间").
import model as m
from model import T
conn = m.init_db(':memory:', hardened=True)
usd = m.add_cash(conn, 'USD')
nvda = m.add_instrument(conn, 'equity', 'NVDA', 'XNAS', 'US', 'USD')
acc = m.add_account(conn, 'IBKR', connector_id=1, external_key='U1')
al = m.add_alias(conn, 'account', acc, 'NVDA'); m.bind(conn, al, nvda, T(2026,12,1))
ln = lambda p: [{'alias': al, 'qty': '10', 'price': (p, 'USD'), 'value': (str(10*int(p)), 'USD')}]
m.add_capture(conn, acc, T(2026,12,15,7), lines=ln('100'))               # Dec 15 07:00 scheduled
m.add_capture(conn, acc, T(2026,12,16,9,30), lines=ln('110'))            # Dec 16: slot 07:00 missed, catch-up at 09:30 (label 补跑)
m.add_capture(conn, acc, T(2026,12,17,7), lines=ln('120'))               # Dec 17 07:00 scheduled
for d in (15, 16, 17):
    v = m.holdings_at(conn, T(2026,12,d,7))                              # "D 日持仓" cutoff = D 07:00
    print('Dec %d view: total=%s capture_as_of=%s gaps=%s' % (d, v.total_usd, v.accounts[acc]['as_of'], v.gaps))
d16 = m.diff(m.holdings_at(conn, T(2026,12,15,7)), m.holdings_at(conn, T(2026,12,16,7)))
d17 = m.diff(m.holdings_at(conn, T(2026,12,16,7)), m.holdings_at(conn, T(2026,12,17,7)))
print('daily change Dec 16:', d16)
print('daily change Dec 17 effects sum:', m.effects_sum(d17), '(two days of movement, 100->120)')
