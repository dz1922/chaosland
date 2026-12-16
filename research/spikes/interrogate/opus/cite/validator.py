"""03 C8/C9 + 04 §1/§2: '回答里的每个数字都来自工具调用' / '校验器检查每个数字引用的 FactId 是否来自本会话'.
MCP tool list (04 §4) has fundamentals_get / prices_history / holdings_get, no compute tool.
Feed a Lynch-style paragraph whose inputs ARE all tool facts, and see what a literal validator does."""
import re
from decimal import Decimal
# Facts returned by tools in this session (fundamentals_get, prices_history), each with a FactId
facts = {'f1': ('price NVDA', Decimal('180.00')), 'f2': ('eps_ttm NVDA', Decimal('3.00')),
         'f3': ('revenue FY2025', Decimal('130.5')), 'f4': ('revenue FY2024', Decimal('60.9')),
         'f5': ('net_debt', Decimal('-40.1')), 'f6': ('ebitda', Decimal('86.1'))}
report = ("现价 180.00[f1]，EPS 3.00[f2]，P/E 60[?]。营收从 60.9[f4] 增到 130.5[f3]，增速 114%[?]，"
          "PEG 约 0.53[?]，按 Fast Grower 尺子 C 分约 10[?]。净负债/EBITDA 为 -0.47[?]，A1 记 yes。")
def check(text):
    bad = []
    for num, ref in re.findall(r'(-?\d+(?:\.\d+)?)%?\[(\w+|\?)\]', text):
        if ref not in facts or facts[ref][1] != Decimal(num):
            bad.append(num)
    return bad
rej = check(report)
print('numbers in report:', len(re.findall(r'\[(\w+|\?)\]', report)), '| rejected (no FactId):', rej)
# the derived values are exact functions of facts, yet none is itself a Fact:
pe = facts['f1'][1] / facts['f2'][1]; g = (facts['f3'][1] / facts['f4'][1] - 1) * 100
print('P/E =', pe, '| growth% =', round(g, 1), '| PEG =', round(pe / g, 2), '| ND/EBITDA =', round(facts['f5'][1] / facts['f6'][1], 2))
