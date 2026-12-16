"""Finding C: 04 §2 「启动 MCP 子进程时传入 KNOWN_AT(会话开始时刻), 所有工具都用 knownAt = KNOWN_AT 读取」
vs 03 C8 「可以在对话里上传截图, 直接进入 C4 的补录流程」. Unmodified model.  Run: python3 probe_c_knownat.py"""
import sqlite3, sys
sys.path.insert(0, 'verify')
import model as m

c = m.init_db(sqlite3.connect(':memory:'))
aapl = m.add_instrument(c, 'equity', 'AAPL', 'XNAS', 'US', 'USD')
mt = m.add_instrument(c, 'equity', '600519', 'XSHG', 'CN', 'CNY'); cny = m.add_cash(c, 'CNY')
ib = m.add_account(c, 'IBKR', 2, 'u1'); pa = m.add_account(c, '平安证券')
al = m.add_alias(c, 'connector', 'ibkr', 'AAPL'); m.bind(c, al, aapl, m.T(2026, 12, 1), 'connector', 2)
m.add_capture(c, ib, m.T(2026, 12, 16, 7), lines=[{'alias': al, 'qty': '100', 'value': ('20000', 'USD')}])
m.add_price(c, cny, m.T(2026, 12, 16, 6), m.T(2026, 12, 16, 6), '0.14', 'USD')

KNOWN_AT = m.T(2026, 12, 16, 10, 0, 0)            # chat session starts; MCP child gets this env var
# 10:05 the user drops a 平安证券 screenshot into THIS chat, confirms every row, host commits it:
al2 = m.add_alias(c, 'account', pa, '贵州茅台'); m.bind(c, al2, mt, m.T(2026, 12, 16, 10, 5), 'user')
m.add_capture(c, pa, m.T(2026, 12, 16, 10, 5), recorded_at=m.T(2026, 12, 16, 10, 5), draft_id=1,
              lines=[{'alias': al2, 'qty': '100', 'price': ('1500', 'CNY'), 'value': ('150000', 'CNY')}])
now = m.T(2026, 12, 16, 10, 6)
ui = m.holdings_at(c, now)                        # window: knownAt = null
ai = m.holdings_at(c, now, known_at=KNOWN_AT)     # MCP tool holdings_get in the same chat
print('10:06 window      : total=%s accounts with data=%s' % (ui.total_usd, [a for a, s in ui.accounts.items() if s['capture']]))
print('10:06 AI same chat: total=%s accounts with data=%s gaps=%s' % (ai.total_usd, [a for a, s in ai.accounts.items() if s['capture']], [g['kind'] for g in ai.gaps]))
# next morning the user reopens the same conversation; the 07:00 run has written a new capture
m.add_capture(c, ib, m.T(2026, 12, 17, 7), lines=[{'alias': al, 'qty': '150', 'value': ('30000', 'USD')}])
t = m.T(2026, 12, 17, 9)
print('next day window      : IBKR qty=%s' % m.holdings_at(c, t).holdings[0].qty)
print('next day AI same chat: IBKR qty=%s' % m.holdings_at(c, t, known_at=KNOWN_AT).holdings[0].qty)
