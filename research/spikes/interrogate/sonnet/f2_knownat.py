# Finding 2: MCP gets KNOWN_AT = session start (04 §2 invariant). C8 lets the user upload a screenshot IN the chat and
# confirm it (C4) -> new capture recorded_at > KNOWN_AT. What do the read-only tools (knownAt=KNOWN_AT) return afterwards?
import model as m
from model import T
conn = m.init_db(':memory:', hardened=True)
usd = m.add_cash(conn, 'USD')
nvda = m.add_instrument(conn, 'equity', 'NVDA', 'XNAS', 'US', 'USD')
ibkr = m.add_account(conn, 'IBKR', connector_id=1, external_key='U1')
pa   = m.add_account(conn, 'PingAn(manual)')
a_n = m.add_alias(conn, 'account', ibkr, 'NVDA'); m.bind(conn, a_n, nvda, T(2026,12,1))
a_x = m.add_alias(conn, 'account', pa, 'NVDA-ps'); m.bind(conn, a_x, nvda, T(2026,12,1))
m.add_price(conn, nvda, T(2026,12,15,21), T(2026,12,15,21), '100', 'USD')
m.add_capture(conn, ibkr, T(2026,12,16,7), lines=[{'alias': a_n, 'qty': '10'}])        # 07:00 snapshot: 10 sh = $1000
KNOWN_AT = T(2026,12,16,9,0,0)                                                           # chat session starts 09:00
print('09:00 session start     total =', m.holdings_at(conn, T(2026,12,16,9,5), KNOWN_AT).total_usd)
# 09:05 user drops a PingAn screenshot into the chat, confirms the draft -> capture recorded 09:05
m.add_capture(conn, pa, T(2026,12,16,9,5), recorded_at=T(2026,12,16,9,5), draft_id=1, lines=[{'alias': a_x, 'qty': '50'}])
print('after user confirms     host/UI view (knownAt=null) total =', m.holdings_at(conn, T(2026,12,16,9,6), None).total_usd)
v = m.holdings_at(conn, T(2026,12,16,9,6), KNOWN_AT)
print('after user confirms     MCP tool view (knownAt=KNOWN_AT) total =', v.total_usd, '| gaps =', v.gaps)
