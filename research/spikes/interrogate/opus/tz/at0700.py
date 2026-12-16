"""03 已定决定 3: 07:00 本地 '美股已经收盘，A 股和港股还没开盘'. 04 §7: dayTz 默认取 Mac 系统时区.
Which markets are mid-session at 07:00 local, by user time zone? (regular sessions; weekday)"""
from datetime import datetime, time
from zoneinfo import ZoneInfo
SESS = {'US': ('America/New_York', [(time(9, 30), time(16, 0))]),
        'HK': ('Asia/Hong_Kong', [(time(9, 30), time(12, 0)), (time(13, 0), time(16, 0))]),
        'CN': ('Asia/Shanghai', [(time(9, 30), time(11, 30)), (time(13, 0), time(15, 0))])}
def status(mkt, utc):
    tz, ss = SESS[mkt]; t = utc.astimezone(ZoneInfo(tz))
    if t.weekday() >= 5: return 'weekend'
    return 'OPEN %s' % t.strftime('%H:%M') if any(a <= t.time() < b for a, b in ss) else 'closed'
for day in ('2026-12-16', '2026-07-15'):
    print('==', day, '(Wed)')
    for user_tz in ('Asia/Shanghai', 'Asia/Singapore', 'Europe/London', 'Europe/Berlin', 'America/New_York', 'America/Los_Angeles', 'Australia/Sydney'):
        local = datetime.fromisoformat(day + 'T07:00').replace(tzinfo=ZoneInfo(user_tz))
        print('  %-20s US:%-11s HK:%-11s CN:%s' % (user_tz, status('US', local), status('HK', local), status('CN', local)))
