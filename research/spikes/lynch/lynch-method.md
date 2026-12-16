# 旧项目里的 Lynch 式选股方法(提取稿)

目的:给 chaosland 的第一个专家 agent(`docs/product/03-spec-v1.md` 的 C9)提供原料。本文只记录旧项目已有的东西和它的位置,不做新设计。

来源:`chaosland-research` 仓,分支 `init`(只读,未改动)。下文的 `file:line` 都相对该仓根目录。旧项目对外叫「Chaosland Score v3(双评分)」。

## 0. 品牌禁令(已有事实)

- 旧项目禁止在公开站点出现 `lynch` 和 `林奇`(不分大小写)。规则写在 `CLAUDE.md:13-19`。对外只能说「Chaosland Score」「财务评分 / Chaosland 特征评分」「Block A/B/C」「Chaosland 量化指标」「逆向/冷门视角」。
- 执行它的是 `tools/preflight.py:32` 的正则 `lynch|林奇` 和 `check_brand`(`tools/preflight.py:41-55`)。它扫 `site/` 下所有文本文件,命中就拒绝发布。
- `CLAUDE.md:19` 记下方法论的来源是 Peter Lynch 的《One Up on Wall Street》,并注明只供内部理解,不写进任何输出。
- 禁令只管 `site/`。代码注释和设计文档里有这个词,例如 `tools/score.py:177`「林奇量化」和 `docs/plans/2026-05-22-two-score-system-design.md`。
- 本文不引用书中原文。

## 1. 方法的步骤(按旧 prompt 的顺序)

旧 system prompt(`agent/src/chaosland_agent/orchestrator.py:37-129`)没有给出编号的分析步骤。它给的是方法论、工具、输出格式和纪律。按 prompt、`redo_with_prose` 工具描述(`agent/src/chaosland_agent/agent_tools.py:221-247`)和 `CLAUDE.md:56-61` 的工作流,实际顺序如下:

1. **查是否已覆盖。** 调 `chaosland_score(ticker)`。已覆盖就读最新 v3 分;未覆盖返回「未在覆盖中」(`orchestrator.py:51`, `orchestrator.py:60-65`, `agent_tools.py:42-64`)。
2. **收集数据,本地优先。** 顺序是富途(`market_quote` / `portfolio` / `chaosland_score`),然后 `frontline_wiki`(写报告前必查,作为第三方观点),最后才用 WebSearch,每次任务最多 2-3 次(`orchestrator.py:104-107`, `orchestrator.py:117-128`)。同一回合内并发调用工具(`orchestrator.py:127`)。
3. **只有新票要做:判断 seed。** 包括 asset 元数据(公司名、6 分类之一、one_liner ≥30 字)和第一期快照:fin_a 6 项、chaos10 10 项、按分类选键的 valuation_inputs,以及 valuation_basis ≥30 字。fin_b 不用给,由富途自动填(`orchestrator.py:62-65`, `agent_tools.py:239-243`)。
4. **写 prose。** 目标约 4000 字。必需的核心段是 conclusion / lead / story(≥2 段)/ drill。建议写全的段是 crayon / numbers / counter / triggers / closing(`orchestrator.py:85-90`, `agent_tools.py:229-238`)。文风规则见 `orchestrator.py:92-102`。
5. **调用一次 `redo_with_prose(ticker, prose, seed?)`。** 写一版就发,不反复打磨(`orchestrator.py:89-90`)。之后的流水线全部是代码,见第 5 节。
6. **回复用户。** 原样放入发布 URL(`orchestrator.py:66`)。涉及买卖时只给分析和触发条件,并强调最终决策在用户(`orchestrator.py:83`)。

prompt 里的分析框架(`orchestrator.py:39-47`):

- 财务腿衡量「是不是好生意,贵不贵」;特征腿衡量「冷不冷门,有没有逆向安全垫」。两条腿要并排看。
- 财务高、特征低,是被热捧的好生意,买的是质量或动量。财务高、特征也高,是被错杀的便宜好货,这是理想情况。`CLAUDE.md:72` 还补了第三种:财务中等、特征高,说明它是因为被冷落才便宜。
- 旧方法偏好无聊、被嫌弃、便宜、低杠杆的公司。已知盲区是低估「贵但真在赢」的 AI 公司。v3 让财务腿主导来纠正这一点,但仍要诚实标出特征腿。

## 2. 清单逐项与评分公式

打分方式统一为:每项 `yes` / `partial` / `no` 分别记 1 / 0.5 / 0(`tools/score.py:44`)。每项存成 `[mark, 理由]` 两元组(`agent_tools.py:195-203`)。块分 = Σmark / 项数 × 10(`tools/score.py:222-232`)。

### Block A:质量/业务(6 项,占财务 40%)

定义在 `tools/score.py:185-192`。全部由模型判断。seed 校验要求理由 ≥10 字(`agent_tools.py:192-197`)。

| ID | 名称 | 检查什么 | 怎么打 | 需要的数据 |
|---|---|---|---|---|
| A1_net_cash_low_lev | 净现金/低杠杆 | Net Debt/EBITDA <1 | 设计稿:<1 记 yes,1-2.5 记 partial,>2.5 记 no(`docs/plans/2026-05-22-two-score-system-design.md` Block A 节);代码不计算 | 资产负债表(现金、有息负债)、EBITDA;MRVL 例子还用了利息覆盖 |
| A2_earnings_quality | 利润质量 | 利润不靠一次性收益;设计稿写「经常性收入 >80%」 | 模型判断 | 利润表、非经常性项目、经营现金流/净利 |
| A3_no_customer_conc | 无大客户依赖 | 有没有单一客户占比 >20% | 有则 no;单一客户未超 20% 但前五集中时打 partial(MRVL 例) | 年报客户集中度披露(10-K 分部或客户附注) |
| A4_moat_niche | 利基/护城河 | 有没有利基市场或护城河 | 模型判断 | 业务描述、市占率、竞争格局(定性) |
| A5_recurring | 重复购买 | 收入是否 recurring | 模型判断(POOL:约 60% 是刚需维护收入) | 收入构成/分部披露 |
| A6_buyback | 回购 | 公司是否在回购 | 模型判断 | 现金流量表回购额、股本变化、回购授权 |

### Block B:量化指标(5 项,占财务 30%)

定义在 `tools/score.py:194-200`。由代码从富途数据打分:`FutuClient.finb_marks`(`agent/src/chaosland_agent/sources/futu.py:349-385`)。取数在 `futu.py:267-296`,用年度口径。

| ID | 名称 | 检查什么 | 怎么打(代码) | 需要的数据 |
|---|---|---|---|---|
| B1_rev_growth | 营收增速 | 年度营收增速 | ≥15% 记 yes,5-15% 记 partial,<5% 记 no;缺数据记 partial(`futu.py:355-358`, `futu.py:380`) | 年度营收增速 |
| B2_earn_ge_rev | 利润增速 ≥ 营收增速 | 经营杠杆 | 净利增速 ≥ 营收增速记 yes;为正但更低记 partial;为负记 no(`futu.py:364-372`) | 年度净利增速、营收增速 |
| B3_roic | ROIC/ROE | 资本回报 | 取 (ROE+ROIC)/2,只有一个就用那个;>15% 记 yes,8-15% 记 partial,<8% 记 no(`futu.py:373-377`, `futu.py:382`) | ROE、ROIC |
| B4_fcf | 现金流 | 经营现金流是否为正 | OCF TTM >0 记 yes,≤0 记 no,缺数据记 partial(`futu.py:378`)。注意它看的是经营现金流,不是自由现金流 | 经营现金流 TTM(理想情况还要 capex,以算出 FCF) |
| B5_inventory | 存货健康 | 存货周转 | 代码固定写 partial(`futu.py:384`);设计稿本意是存货增速 ≤ 营收增速记 yes | 存货周转率,或存货增速与营收增速 |

富途没有覆盖时,保留模型给的 mark,把占位理由换成「公开数据估计」(`agent/src/chaosland_agent/worker.py:62-76`)。

### Block C:估值(0-10,占财务 30%)

`valuation_score(category, inp)` 在 `tools/score.py:100-142`。输入由模型判断并写进 `valuation_inputs`。各分类的必需键在 `agent_tools.py:169-176`。见第 3 节。

### Chaosland 特征(10 项,占综合 10%)

定义在 `tools/score.py:202-213`。全部由模型判断,seed 校验要求理由 ≥8 字(`agent_tools.py:198-203`)。

| ID | 名称 | 检查什么 | 需要的数据 |
|---|---|---|---|
| K1_dull_name | 名字无聊/可笑 | 公司名有没有炒作色彩 | 公司名(定性) |
| K2_dull_business | 业务无聊 | 业务是否乏味、无人谈论 | 业务描述 |
| K3_disagreeable | 业务令人反感 | 业务是否让人不愿碰 | 业务描述 |
| K4_spinoff | 分拆股 | 是否是近期分拆出来的 | 公司公告、上市历史 |
| K5_no_institutions | 机构不持有、分析师不跟踪 | 机构持股比例、卖方覆盖数量 | **机构持股、分析师覆盖数** |
| K6_rumored_shunned | 流言缠身、被嫌弃 | 市场情绪是否冷落;股价从高位腰斩算 partial(POOL 例) | 新闻/情绪、价格历史 |
| K7_depressing | 让人压抑 | 主题是否压抑 | 定性 |
| K8_no_growth_industry | 零增长行业 | 行业增速 | 行业数据(定性即可) |
| K9_tech_user | 技术的使用者 | 是否用技术降本,而不是卖技术 | 业务描述 |
| K10_insider_buying | 内幕人买入 | 近期内部人是否公开市场买入 | **内部人交易记录(Form 4 或港股权益披露)** |

### 公式

- `A_sub = ΣA/6×10`,`B_sub = ΣB/5×10`(`tools/score.py:237-238`)
- `财务 = clamp(0.40×A_sub + 0.30×B_sub + 0.30×C)`(`tools/score.py:215-217`, `tools/score.py:240-241`)
- `特征 = ΣK/10×10`(`tools/score.py:249-252`)
- `综合 = round(clamp(0.90×财务 + 0.10×特征, 0, 10), 1)`(`tools/score.py:218-219`, `tools/score.py:255-257`)
- 判定档位(`tools/score.py:258-265`):≥8.0「典型」;≥6.5「部分符合(偏强)」;≥5.0「中性,等催化剂或更好价位」;其余「不符合,跳过」。
- 权重为什么是 90/10:试过 70/30,会把 MRVL 这类财务强但热门的票压进中性档(设计稿「权重定档」节)。

算例(用仓里数据,经人工复算,一致):

- MRVL 2026-07-29:A=4.5/6→7.5,B=4/5→8.0,PEG 1.9→C=1.4;财务 5.82,特征 1.0,综合 5.3。
- POOL 2026-07-07:A=5.5/6→9.17,B=2.5/5→5.0,`pe_pctile` 0.4→C=6.0;财务 6.97,特征 3.0,综合 6.6。

### 对照:v2 和更早的清单

- **v2,16 项**(`tools/score.py:16-42`, `tools/score.py:53-70`):13 条核心特征 C1-C13 各记 1.0,3 条安全项 S1-S3 各记 2.0,满分 19。`质量 = raw/19×10`,`综合 = 0.70×质量 + 0.30×估值`(`tools/score.py:145-163`)。迁移到 v3 的映射在 `tools/migrate_v2_to_v3.py:30-47`:S1-S3 变成 A1-A3;C9 利基、C10 重复购买、C13 回购变成 A4-A6;其余 10 条变成 K1-K10。B 块是 v3 新增的。v2 的问题是逆向特征稀释了财务质量,导致 AI 赢家系统性低分(设计稿「动机」节)。
- **`archive/legacy_v2_reports/` 里其实是更早的 25 项分组加权清单。** 目录名写的是 v2,但 `CLAUDE.md:37` 把它称为「v1 任意 25 项(废弃)」。分组如下:A 资产负债表 ×2.0、B 内幕人/控股股东 ×2.0、C 业务特征 ×1.0、D 治理 ×1.0、E 行业/估值环境 ×0.5,外加 F 组红旗扣分(F1 一次性收益 >50%、F2 单一客户 >20%、F3 高负债 + 现金紧张)。报告还有一节「仓位 sizing」,`When to Sell` 只写卖出条件(例如 `archive/legacy_v2_reports/WOLF_2026-05-14.html`)。v3 去掉了红旗扣分和仓位 sizing。

## 3. 六类股票,以及它们怎样改变估值判断

分类决定 Block C 用哪把尺子。名单在 `tools/score.py:100-140`,中文名在 `tools/render_report.py:36-39`。seed 只接受这 6 类(`agent_tools.py:162-164`)。工具描述里写的是「7 选 1」(`agent_tools.py:63`, `agent_tools.py:240`),但第 7 类 Story Stock 会让 score.py 报 ValueError,所以实际只有 6 类。

| 分类 | 估值尺子 | 公式(`tools/score.py`) | 必需键 | 需要的数据 |
|---|---|---|---|---|
| Fast Grower 快速成长 | PEG | ≤0.5 记 10;0.5-1 从 10 线性降到 6;1-1.5 从 6 降到 3;1.5-2 从 3 降到 1;>2 从 1 降到 0(`:77-86`, `:104-107`) | `peg` | P/E(常用 NTM)、预期增速 → **需要分析师一致预期 EPS 和增速** |
| Stalwart 稳健股 | P/E 在自身历史中的分位 | `10 - 分位×10`(`:108-112`) | `pe_pctile` | **多年 P/E 历史序列** |
| Cyclical 周期股 | P/B 加周期位置 | `0.6×band(PB; 0.6/1.2/2.0) + 0.4×(10-周期位置×10)`;周期位置默认 0.5(`:113-120`) | `pb`,可选 `cycle_pos` | P/B(净资产)、周期位置由模型判断 |
| Asset Play 资产隐藏 | P/NAV | `band(P/NAV; 0.5/0.8/1.2)`(`:121-124`) | `p_nav` | **NAV 估算**(分部估值、持股市值、重置价值),模型判断 |
| Slow Grower 慢成长 | 股息率加派息覆盖 | `0.7×min(股息率/6%×10, 10) + 0.3×覆盖×10`;覆盖默认 0.7(`:125-131`) | `div_yield`(小数),可选 `payout_cover` | 每股股息、派息率或 FCF 覆盖 |
| Turnaround 困境反转 | 存活力加 EV/正常化盈利 | `0.6×存活力×10 + 0.4×band(EV/正常化盈利; 6/12/20)`;倍数默认 12(`:132-138`) | `survivability`(0-1),可选 `ev_norm_earn` | 现金、债务到期、烧钱速度;EV;正常化盈利由模型判断 |

`_ratio_band(x, cheap, mid, rich)`(`tools/score.py:89-97`):x≤cheap 记 10,x=mid 记 5,x≥rich 记 0,中间分段线性。

分类还影响下面几处:

- **P/E 幻觉闸的容忍度**(`tools/preflight.py:132-133`):Stalwart 和 Slow Grower 30%,Cyclical 35%,Turnaround 40%,Fast Grower 和 Asset Play 60%(trailing P/E 在低基数或重 SBC 时会失真)。
- **报告的分类节**:6 类逐一标为主类、副类或否,并写理由(`tools/render_report.py:276-286`)。理由来自 `prose.category_reasons`。
- **主类和副类**:`asset.json` 里有 `category_primary` 和 `category_secondary`。只有主类参与打分。

## 4. 报告结构

模板是 `tools/render_report.py`,参考样例是 MRVL 和 POOL(`CLAUDE.md:63`)。结构、分数、清单、sparkline 和分类都由代码确定性生成。LLM 只写 `prose.json` 里的叙事插槽(`tools/render_report.py:13-15`)。某段为空时,整节连同标题一起隐藏(`tools/render_report.py:300`)。

按页面顺序(`tools/render_report.py:365-463`):

| # | 节 | 由谁产生 | 必须包含什么 |
|---|---|---|---|
| 头 | 报头 | 代码 | 公司名(ticker_alt)、subtitle(默认用 one_liner)、快照日期、价格、市值、`meta_extra` |
| — | 方法说明 | 代码 | 固定的 v3 公式说明(`:112-117`) |
| — | 结论 banner | prose `conclusion {kind: warn/good, title, body_html}` | 一句定性加一段判断。MRVL 的写法是「好生意,但无逆向安全垫」,并写出适合谁、不适合谁 |
| — | 四格卡片 | 代码,第 4 格可用 prose `card4` | 分类、综合分加判定、财务/特征 |
| — | 导语 | prose `lead`(核心段) | 立住论点 |
| 1 | 评分轨迹 | 代码 | sparkline,以及每期的价格、财务、特征、综合、判定;prose `track_note` 可选 |
| 2 | 双评分拆解 | 代码,prose `score_interp`、`block_c_note` 可选 | 子分;score-box(preflight 要求它和 timeline 一致,`tools/preflight.py:114-119`);A/B/C 拆解;A、B、K 三份清单,每项带标记和理由 |
| 3 | The Story | prose `story[]`(核心,≥2 段,理想 4 段),`frontline` 可选 | 每段 300-600 字连贯散文,第一人称,有判断。依次讲:生意是什么、为什么这样打分、两条腿分别说明什么、结论。禁用列表(`orchestrator.py:92-102`)。frontline 是第三方佐证,要注明出处 |
| 4 | The Category | 代码,理由来自 prose `category_reasons` | 6 类逐一判断主/副/否 |
| 5 | **Crayon Test(蜡笔测试)** | prose `crayon[]` | 用小孩也能懂的几句话讲清公司:卖什么、谁买单、为什么涨、为什么可能跌(MRVL 写了 4 条,POOL 也是 4 条) |
| 6 | The Numbers | prose `numbers[[val, text_html]]` | 关键数字,每个配一句解释(MRVL 5 个,POOL 7 个) |
| 7 | **What Could Go Wrong(反方)** | prose `counter[{title, meta, body}]` | 认真展开的反方论点(两个样例各 3 条:估值、客户集中、周期性等) |
| — | **Two-Minute Drill** | prose `drill`(核心段) | 整篇的浓缩:生意、核心论点、分数画像、和第三方观点的分歧、什么情况下买 |
| 8 | **When to Buy / Sell(触发条件)** | prose `triggers[]` | 买入、加仓、减仓、清仓各给可检验的条件,例如「PEG 跌破 1.0」「连续两季数据中心营收同比下滑」 |
| — | 收尾 | prose `closing` | 纪律:仓位建议、什么时候绝对不要追 |

`redo_with_prose` 只硬性检查 conclusion、lead、story ≥2 段、drill 是否存在(`agent_tools.py:287-302`)。其余各段不检查,长度也不检查。

## 5. 模型判断什么,代码计算什么

| 模型判断 | 代码计算 |
|---|---|
| 分类(主/副) | A/B/C/K 子分、财务分、特征分、综合分、判定档位(`tools/score.py`) |
| fin_a 6 项的 mark 和理由 | fin_b 5 项的 mark(富途数据加阈值,`futu.py:349-385`);富途无覆盖时才沿用模型的 mark |
| chaos10 10 项的 mark 和理由 | 实时价格、市值、trailing P/E、EPS 写进快照(`worker.py:96-123`) |
| valuation_inputs 的数值(PEG、P/E 分位、P/NAV、存活力、周期位置……)和 valuation_basis | Block C 分数(`tools/score.py:100-142`) |
| 全部 prose 叙事 | 报告结构、清单、sparkline、score-box(`tools/render_report.py`) |
| 什么时候用 WebSearch、用几次 | 发布闸:品牌、JSON、score-box 对账、必备区块、源数据不外服、P/E 幻觉(`tools/preflight.py`) |

规则是「分数只由 `tools/score.py` 计算,人工绝不手填或手改」(`CLAUDE.md:25`)。但 A、K 和估值输入本身都是模型给的,所以代码只保证算术和渲染是确定的,判断仍是模型的。

## 6. 已知弱点

| 弱点 | 证据 | 属于方法还是旧管道 |
|---|---|---|
| **刷新时分数冻结** | `ensure_today_snapshot` 把上一期快照整份深拷贝成今天的快照(`worker.py:243-263`)。刷新只更新价格、P/E 和 fin_b(`worker.py:298-300`),fin_a、chaos10、`valuation_inputs` 都原样沿用。MRVL 三期价格 198.7、301.65、174.47,富途 P/E 从 98 变到 57,但 PEG 一直是 1.9,三期综合分都是 5.3。POOL 四期价格从 184 涨到 215,`pe_pctile` 一直是 0.4,综合分一直是 6.6。按 2026-06-04 的 P/E 98 粗算,PEG 会超过 3,C 变成 0,综合分掉到约 5.0(推断) | **旧管道。** 方法本身要求估值随价格变化;问题是估值输入由模型给一次之后,没有任何代码根据实时 P/E 重新计算 |
| **港股和 A 股代码处理** | 市场判断只看代码前缀是否以 `00`-`09` 开头(`agent_tools.py:305`)。仓里实际的写法是 `1810.HK`、`HK.09896`、`300308.SZ`、`300866`,全部被当成 US,于是拼出 `US.1810.HK` 这种代码。结果 6 只港股/A 股资产都没有 `futu_pe`,Block B 五项全是占位的 partial,理由写着「公开数据估计」,B_sub 恒为 5.0;P/E 幻觉闸对它们完全不生效(`preflight.py:157-159`)。`portfolio()` 只查 HK 账户(`agent_tools.py:77`) | **旧管道。** 代码规范化缺失 |
| **P/E 幻觉** | 已发生的例子:GOOG 的 prose 写 17x,实际是 33x(`preflight.py:139`)。修法是事后的正则闸(`preflight.py:123-182`)。这个闸有漏洞:只认「P/E 数字x」的写法,所以 `P/E 25-27x` 这种区间写法不命中;POOL drill 写了 P/E 25-27x,富途实际是 19.84x,闸没拦住。trailing P/E 不在 5-50x 时直接跳过;带「以下」「触发」等词的上下文也跳过。prose 和输入之间也不一致:MRVL 的 counter 和 drill 写 PEG 1.2-1.5,输入里是 1.9;prose 写 ROIC 12-15%,富途数据是 6.3% | **两者都有。** 管道层面:数字不来自工具调用,只靠事后正则核对。方法层面:让模型在叙事里自由写估值数字。chaosland 的 C9 验收标准「建议里没有任何无出处的数字」正好针对这一点 |
| **prose 太短** | 目标是约 4000 字(`orchestrator.py:87`),但工具只检查核心段是否存在,不检查长度(`agent_tools.py:276-302`)。这是有意的:之前逐段卡字数会让模型反复重写,陷入死循环。实际 JSON 长度:MRVL 的 story 4 段一共约 2.7k 字符,POOL 约 1.9k 字符;POOL 的 crayon 4 条一共 60 字符,frontline 只有 50 字符。所有段加起来远低于 4000 字 | **旧管道**(长度门槛和单次发布的取舍),外加 prompt 的引导力度不够。方法对报告深度的要求没有变 |
| 其他(顺带记下) | B5 恒为 partial,B4 用经营现金流代替自由现金流(`futu.py:378-384`);分类说的「7 选 1」和代码的 6 类不一致;「价格 vs 实时价」陷阱(`CLAUDE.md:89`);「困境反转已兑现但仍按旧状态打分」陷阱(`CLAUDE.md:88`,WOLF) | B4/B5 是管道;WOLF 是方法缺少「输入是否过时」检查,也是冻结问题的另一面 |

## 7. 数据需求清单(给 chaosland 数据层)

**图例:** 「持仓/报价」表示只靠持仓和行情就够。「财报」表示需要财务报表。「预期」表示需要分析师数据。「另类」表示需要持股、内部人交易、新闻等。「定性」表示模型凭公开描述判断,没有硬数据也能打,但需要可引用的来源。

| 项 | 需要的数据 | 超出持仓/报价? |
|---|---|---|
| 价格、市值 | 实时报价、总股本 | 否 |
| trailing P/E、EPS | 报价快照(富途 `get_market_snapshot`) | 否(行情接口通常直接给) |
| A1 净现金/低杠杆 | 现金、有息负债、EBITDA、利息费用 | **是:财报** |
| A2 利润质量 | 净利、非经常性损益、经营现金流 | **是:财报** |
| A3 客户集中 | 年报中的主要客户占比 | **是:财报附注** |
| A4 护城河 | 业务描述、市占率 | 定性(加行业数据) |
| A5 recurring | 收入分部/构成 | **是:财报分部** |
| A6 回购 | 回购金额、股本变化 | **是:现金流量表** |
| B1 营收增速 | 年度营收(两期) | **是:财报** |
| B2 利润增速 ≥ 营收增速 | 年度净利(两期)、营收 | **是:财报** |
| B3 ROIC/ROE | 净利、权益、投入资本 | **是:财报** |
| B4 现金流 | 经营现金流 TTM、capex | **是:财报** |
| B5 存货 | 存货(两期)、营收或销货成本 | **是:财报** |
| C · Fast Grower | NTM P/E、预期增速 → PEG | **是:预期** |
| C · Stalwart | 多年 P/E 历史 | **是:历史估值序列**(价格历史加历史 EPS) |
| C · Cyclical | 每股净资产(P/B)、周期位置 | **是:财报**;周期位置定性 |
| C · Asset Play | NAV(分部、持股、重置价值) | **是:财报加持股市值**;多半定性 |
| C · Slow Grower | 每股股息、派息率/FCF 覆盖 | **是:财报/分红记录** |
| C · Turnaround | 现金、债务到期、烧钱速度、EV、正常化盈利 | **是:财报**;正常化盈利定性 |
| K1-K3、K7、K9 | 公司名、业务描述 | 定性 |
| K4 分拆 | 上市历史、公司行动 | **是:另类(公司公告)** |
| K5 机构/分析师 | 机构持股比例、卖方覆盖数 | **是:预期/另类** |
| K6 被嫌弃 | 新闻情绪、价格历史(距高点回撤) | 价格历史:否(行情);情绪:**是:另类(新闻)** |
| K8 零增长行业 | 行业增速 | 定性/**另类(行业数据)** |
| K10 内部人买入 | 内部人交易记录(Form 4、港交所权益披露) | **是:另类** |
| frontline 佐证 | 第三方研究 wiki(financial-frontline) | **是:另类(第三方观点)** |
| 触发条件 | 视条件而定,多数引用 PEG、P/E、营收、份额 | 同上,混合 |

**结论:** 只靠持仓和报价,只能填价格、市值、trailing P/E,以及 K6 的价格部分。22 项打分里,A 全部 6 项、B 全部 5 项和任何一把估值尺子都需要财务报表。Fast Grower(样例里最常见的分类)还需要分析师预期。K5、K10 需要持股和内部人数据。旧项目靠富途 screener 的年度字段填 B 块,没覆盖的部分靠模型凭记忆或 WebSearch 补,这正是 P/E 幻觉和港股数据缺失的来源。
