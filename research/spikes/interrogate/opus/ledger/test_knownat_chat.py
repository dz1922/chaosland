"""04 §2: MCP 子进程带 KNOWN_AT(会话开始时刻), 所有工具都用 knownAt=KNOWN_AT 读取.
03 C8: 用户可以在对话里上传截图, 直接进入 C4 补录. Same session: upload -> confirm -> ask total."""
import model as m
c = m.init_db(':memory:', hardened=True)
usd = None
nvda = m.add_instrument(c, 'equity', 'NVDA', 'XNAS', 'US', 'USD')
ib = m.add_account(c, 'IBKR', connector_id=1, external_key='U1')
al = m.add_alias(c, 'connector', 'snaptrade', 'NVDA'); m.bind(c, al, nvda, '2026-12-01T00:00:00Z', by='connector', connector_id=1)
m.add_capture(c, ib, '2026-12-16T07:00:03Z', lines=[{'alias': al, 'qty': '10', 'price': ('100', 'USD'), 'value': ('1000', 'USD')}])
KNOWN_AT = '2026-12-16T10:00:00Z'                      # chat session starts; MCP spawned with this
# 10:02 user drops a Ping An screenshot in the chat, confirms rows at 10:05 -> host commits
pingan = m.add_account(c, '平安证券')
pa = m.add_instrument(c, 'equity', '601318', 'XSHG', 'CN', 'CNY'); cny = m.add_cash(c, 'CNY')
m.add_price(c, cny, '2026-12-16T00:00:00Z', '2026-12-16T00:00:01Z', '0.14', 'USD')
a2 = m.add_alias(c, 'account', pingan, '中国平安'); m.bind(c, a2, pa, '2026-12-16T10:05:00Z')
m.add_capture(c, pingan, '2026-12-16T10:02:00Z', recorded_at='2026-12-16T10:05:00Z', draft_id=1,
              lines=[{'alias': a2, 'qty': '1000', 'price': ('50', 'CNY'), 'value': ('50000', 'CNY')}])
# 10:06 user, same session: "现在我总共多少钱?"  -> MCP holdings_get at knownAt=KNOWN_AT
v = m.holdings_at(c, '2026-12-16T10:06:00Z', known_at=KNOWN_AT)
print('MCP (knownAt=KNOWN_AT) total_usd =', v.total_usd, '| gaps =', [(g['kind'], g.get('account_id')) for g in v.gaps])
w = m.holdings_at(c, '2026-12-16T10:06:00Z', known_at=None)
print('window  (knownAt=null)  total_usd =', w.total_usd, '| gaps =', [(g['kind'], g.get('account_id')) for g in w.gaps])
