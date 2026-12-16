"""Finding D: 04 §2 「校验器检查每个数字引用的 FactId 是否来自本会话」, v1-2 「17x/33x 这种错误到这一步就会被拦下」.
Two validators over the same three sentences.  Run: python3 probe_d_validator.py"""
import re
FACTS = {'F1': ('GOOG trailing P/E', '33'), 'F2': ('GOOG EPS growth FY2025 %', '22'), 'F3': ('NVDA market value', '29040'), 'F4': ('total', '78700')}
ANSWERS = [
    ('old-project error', 'GOOG 的 P/E 是 17x[F1]，不贵。'),
    ('Lynch needs PEG  ', 'GOOG 的 PEG 是 1.5[F1][F2]，高于 1。'),            # 33 / 22 = 1.5, correct, derived
    ('real spike answer', 'NVDA 市值 29040[F3]，约占组合 36.9%[F3][F4]。'),   # 29040 / 78700, correct, derived
]
NUM = re.compile(r'(?<![A-Za-z\d.])(\d+(?:\.\d+)?)%?x?((?:\[F\d+\])*)')
def check(text, value_must_match):
    bad = []
    for num, cites in NUM.findall(text):
        ids = re.findall(r'F\d+', cites)
        if not ids or any(i not in FACTS for i in ids): bad.append(num + ' (no citation)')
        elif value_must_match and all(FACTS[i][1] != num for i in ids): bad.append(num + ' (!= cited fact)')
    return bad
for name, rule in (('A. as written: cited FactId exists in this session', False), ('B. stricter: number must equal a cited fact', True)):
    print(name)
    for label, text in ANSWERS:
        bad = check(text, rule)
        print('   %s  %s  ->  %s' % (label, text, 'REJECT ' + str(bad) if bad else 'accept'))
