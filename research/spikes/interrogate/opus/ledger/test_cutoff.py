"""04 §5/§7: 'D 日持仓' = cutoff D 07:00 (dayTz); capture asOf = fetch time ('capture 的时间是拉取时间（07:00）').
Run with the copied executable model. dayTz = Asia/Shanghai (07:00 CST = 23:00Z previous day)."""
import sqlite3
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo
import model as m

TZ = ZoneInfo('Asia/Shanghai')
def local(y, mo, d, h, mi=0, s=0):
    return m.iso(datetime(y, mo, d, h, mi, s, tzinfo=TZ).astimezone(ZoneInfo('UTC')).replace(tzinfo=None))
def day_cutoff(y, mo, d):            # 04 §7: D 日截止时刻 = D 日 07:00 (dayTz)
    return local(y, mo, d, 7)

c = m.init_db(':memory:', hardened=True)
nvda = m.add_instrument(c, 'equity', 'NVDA', 'XNAS', 'US', 'USD')
acc = m.add_account(c, 'IBKR', connector_id=1, external_key='U1')
al = m.add_alias(c, 'connector', 'snaptrade', 'NVDA')
m.bind(c, al, nvda, local(2026, 12, 1, 7), by='connector', connector_id=1)
# quotes: US close each evening (as_of 21:00Z = 05:00 CST next morning)
for d, px in [(14, '100'), (15, '110'), (16, '120')]:
    m.add_price(c, nvda, m.T(2026, 12, d - 1, 21), m.T(2026, 12, d - 1, 21, 5), px, 'USD')

# daily 07:00 run: fetch completes a few seconds after the slot
m.add_capture(c, acc, local(2026, 12, 14, 7, 0, 4), lines=[{'alias': al, 'qty': '10', 'price': ('100', 'USD'), 'value': ('1000', 'USD')}])
m.add_capture(c, acc, local(2026, 12, 15, 7, 0, 3), lines=[{'alias': al, 'qty': '15', 'price': ('110', 'USD'), 'value': ('1650', 'USD')}])
# 12-16: Mac asleep at 07:00, catch-up run at 09:30 after wake
m.add_capture(c, acc, local(2026, 12, 16, 9, 30, 0), lines=[{'alias': al, 'qty': '20', 'price': ('120', 'USD'), 'value': ('2400', 'USD')}])

for d in (14, 15, 16):
    v = m.holdings_at(c, day_cutoff(2026, 12, d))
    st = v.accounts[acc]
    print('D=12-%d cutoff=%s  effective capture as_of=%s  qty=%s  usd=%s  gaps=%s'
          % (d, v.cutoff, st['as_of'], [str(h.qty) for h in v.holdings], v.total_usd, [g['kind'] for g in v.gaps]))
ch = m.diff(m.holdings_at(c, day_cutoff(2026, 12, 15)), m.holdings_at(c, day_cutoff(2026, 12, 16)))
print('daily change 12-15 -> 12-16:', [(x['reason'], str(x.get('before')), str(x.get('after'))) for x in ch])
