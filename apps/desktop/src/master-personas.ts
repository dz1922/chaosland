// Multi-master investment persona registry for single-stock evaluation.
// Each persona captures an original, structured Chinese decision framework inspired by public value-investing
// methodologies (never verbatim copyrighted text and never theatrical voice role-play).

export const MASTER_IDS = ["lynch", "buffett", "duan", "munger"] as const;
export type MasterId = (typeof MASTER_IDS)[number];

export const NON_LYNCH_MASTER_IDS = ["buffett", "duan", "munger"] as const;
export type NonLynchMasterId = (typeof NON_LYNCH_MASTER_IDS)[number];

export type MasterDimensionSpec = {
  readonly id: string;
  readonly title: string;
  readonly focus: string;
  readonly checkpoints: readonly string[];
  readonly redLines: readonly string[];
};

export type MasterPersona = {
  readonly id: MasterId;
  readonly name: string;
  readonly shortName: string;
  readonly subtitle: string;
  readonly tagline: string;
  readonly focusTags: readonly string[];
  readonly engineKind: "lynch" | "structured";
  readonly actionLabel: string;
  readonly checklistTitle: string;
  readonly coreQuestions: readonly string[];
  readonly dimensions: readonly MasterDimensionSpec[];
  readonly vetoItems: readonly string[];
  readonly styleGuide: readonly string[];
  readonly promptTemplate: string;
};

/** Plain-Chinese metadata exposed to the renderer (never includes internal templates or technical labels). */
export type MasterPersonaSummary = {
  readonly id: MasterId;
  readonly name: string;
  readonly shortName: string;
  readonly subtitle: string;
  readonly tagline: string;
  readonly focusTags: readonly string[];
  readonly engineKind: "lynch" | "structured";
  readonly usesLynchCategory: boolean;
  readonly actionLabel: string;
  readonly checklistTitle: string;
  readonly coreQuestions: readonly string[];
  readonly dimensions: readonly {
    readonly id: string;
    readonly title: string;
    readonly focus: string;
  }[];
};

const SHARED_STYLE_CONSTRAINTS: readonly string[] = [
  "先亮明核心判断和主要依据，再展开逐维度审视。",
  "明确指出当前资料中未知的部分、关键假设与最有力的反面论证，不做模棱两可的套话。",
  "以理性分析伙伴口吻直接陈述事实与逻辑，不做口号式表演或浮夸模仿。",
  "严禁编造账本里没有的财报、价格或比例数字；缺数据时明确写「当前未收录该项数据，待核实」。",
  "不给出具体买卖点位或交易指令，只做决策框架体检与风险提醒。",
];

function buildPromptTemplate(input: {
  readonly name: string;
  readonly subtitle: string;
  readonly tagline: string;
  readonly coreQuestions: readonly string[];
  readonly dimensions: readonly MasterDimensionSpec[];
  readonly vetoItems: readonly string[];
  readonly checklistTitle: string;
  readonly styleGuide: readonly string[];
}): string {
  const dimLines = input.dimensions.map(
    (d, idx) =>
      `${idx + 1}. 【${d.title}】（标识：${d.id}）— 关注：${d.focus}；检查要点：${d.checkpoints.join("；")}；红线：${d.redLines.join("；")}`,
  );
  return [
    `请严格运用「${input.name}（${input.subtitle}）」的结构化决策框架，对目标股票做深度单股审视。`,
    `框架核心理念：${input.tagline}`,
    "必问的核心问题：",
    ...input.coreQuestions.map((q) => `· ${q}`),
    "逐维度审视结构（必须逐一覆盖，不得遗漏）：",
    ...dimLines,
    `专属检查（${input.checklistTitle}）：`,
    ...input.vetoItems.map((v) => `· ${v}`),
    "思考与表达约束：",
    ...input.styleGuide.map((s) => `· ${s}`),
  ].join("\n");
}

const LYNCH_DIMENSIONS: readonly MasterDimensionSpec[] = [
  {
    id: "business_quality",
    title: "质量与业务位置",
    focus: "业务是否简单易懂、是否具备细分领域护城河与稳健资产负债表",
    checkpoints: ["核心产品与盈利模式是否容易向普通人讲清", "资产负债是否轻盈稳健", "是否具备可复制的扩张空间"],
    redLines: ["高杠杆扩张且现金流长期为负", "依赖概念炒作而无真实盈利支撑"],
  },
  {
    id: "financial_growth",
    title: "财务表现与盈利增速",
    focus: "营收与盈利增长的持续性、净资产回报及存货与现金流匹配度",
    checkpoints: ["营收与盈利增速是否稳定匹配", "经营现金流是否支撑账面利润", "存货增速是否快于销售增速"],
    redLines: ["利润增长与现金流长期背离", "存货异常积压却仍盲目扩产"],
  },
  {
    id: "valuation_peg",
    title: "分类估值与成长匹配",
    focus: "按六大企业分类评估市盈率与盈利增速是否匹配",
    checkpoints: ["企业类别是否符合当前成长阶段", "市盈率相对盈利增速是否留有空间", "股息或资产底是否提供保护"],
    redLines: ["增速放缓但估值仍按高速成长期定价", "用错企业分类套用不匹配的估值尺子"],
  },
  {
    id: "lynch_signals",
    title: "日常线索与跟踪信号",
    focus: "日常可见的产品热度、管理层增持与回购、机构关注度与证伪条件",
    checkpoints: ["是否存在普通消费者能提前察觉的业务转折", "管理层是否在低估时回购或增持", "买入逻辑中的证伪条件是否被触发"],
    redLines: ["盲目多元化收购拖累主业", "买入故事已经改变却不愿承认"],
  },
];

const BUFFETT_DIMENSIONS: readonly MasterDimensionSpec[] = [
  {
    id: "circle_of_competence",
    title: "能力圈与生意可理解度",
    focus: "先划定能力圈边界，确认这门生意在未来长期内的赚钱逻辑是否清晰可见",
    checkpoints: [
      "能否用直白的话说清它靠什么赚钱、客户为何持续付费",
      "十年后的行业格局与核心盈利驱动是否具备可预测性",
      "当前持有理由是建立在生意本身，还是短期行情猜测",
    ],
    redLines: ["核心技术路线或商业模式瞬息万变、长期盈利完全无法预测", "看不懂收入来源却因为涨势追买"],
  },
  {
    id: "moat_economics",
    title: "护城河与生意经济学",
    focus: "审视竞争壁垒的真实来源、定价权与长期高资本回报的可持续性",
    checkpoints: [
      "护城河来自品牌心智、转换成本、网络效应还是成本优势",
      "面对通胀或成本上升时，是否具备不丢份额的提价能力",
      "净资产回报与投入资本回报是否长期高于普通生意",
    ],
    redLines: ["同质化严重、只能靠打价格战维持份额", "需要不断砸钱维持旧产能却换不回超额回报"],
  },
  {
    id: "financial_owner_earnings",
    title: "财务稳健与所有者盈余",
    focus: "穿透账面利润，检验自由现金流、维持性资本开支与债务安全垫",
    checkpoints: [
      "经营现金流扣除资本开支后，是否能留下真实可支配的所有者盈余",
      "现金与有息负债结构能否安然度过行业低谷与信贷收紧",
      "是否存在会计美化、应收或存货堆积掩盖现金流失",
    ],
    redLines: ["账面盈利但经营现金流长期干涸", "净负债过高，一旦景气下行就被迫稀释或违约"],
  },
  {
    id: "management_capital_allocation",
    title: "管理层治理与资本配置",
    focus: "评估管理层是否诚实坦荡，以及留存收益、回购、分红与并购是否增厚股东价值",
    checkpoints: [
      "留存的每一份利润是否投向了高回报业务，而非盲目铺摊子",
      "股份回购是否在估值合理偏低时执行，而非高位消耗现金",
      "管理层是否坦诚面对失误，激励机制是否与长期股东一致",
    ],
    redLines: ["热衷高溢价跨界并购做大规模却摊薄每股价值", "治理失信、频繁关联交易或损害中小股东利益"],
  },
  {
    id: "valuation_margin_of_safety",
    title: "估值与安全边际",
    focus: "区分好公司与好价格，审视当前价格相对内在价值是否留有足够缓冲",
    checkpoints: [
      "当前估值隐含的增长与利润率预期是否过于乐观",
      "在保守情景下，永久性本金损失的概率有多大",
      "仓位占比与确定性是否匹配，是否存在清晰的证伪监控指标",
    ],
    redLines: ["好公司但定价透支多年完美预期、毫无安全边际", "核心假设一旦失效就会造成不可逆的本金损失"],
  },
];

const DUAN_DIMENSIONS: readonly MasterDimensionSpec[] = [
  {
    id: "know_or_pass",
    title: "能力圈与「懂不懂」",
    focus: "先问自己到底懂不懂这家公司，懂是所有投资判断的前提，不懂就坚决不做",
    checkpoints: [
      "如果明天市场关闭数年，是否依然安心作为股东长期持有",
      "假如股价腰斩或经历大幅回撤，是想补仓还是会恐慌离场",
      "知道自己能力圈边界在哪，不把听说来的故事当成真懂",
    ],
    redLines: ["根本看不懂生意本质，却因熟人推荐或热闹题材买入", "扛不住正常大幅波动，本质上没看懂公司"],
  },
  {
    id: "right_business",
    title: "对的生意与商业模式",
    focus: "按「对的生意大于对的人、对的人大于对的价格」先看生意本身是否足够好",
    checkpoints: [
      "商业模式是否具备清晰差异化，能挡住竞争对手简单复制",
      "从十年后回望今天，这门生意产生长期净现金流的能力会不会更强",
      "是否具备稳定的用户黏性与定价能力，而不是靠补贴换增长",
    ],
    redLines: ["好产品但没有好商业模式，谁都能进来打价格战", "依赖持续外部融资或讲新故事才能维持运转"],
  },
  {
    id: "right_people_culture",
    title: "对的人与企业文化",
    focus: "审视企业是否「本分」、专注用户长期价值，以及组织文化能否经受诱惑考验",
    checkpoints: [
      "管理层是否坚持做对的事情，不为短期业绩去损害用户体验",
      "遇到行业风口和诱惑时，有没有守住专注主业的定力",
      "企业文化是否已经沉淀到组织里，而非只靠某一位明星高管",
    ],
    redLines: ["不本分、频繁追热点跨界、靠透支口碑换短期利润", "为了迎合短期股价讲夸张预期或粉饰业绩"],
  },
  {
    id: "right_price_opportunity_cost",
    title: "对的价格与机会成本",
    focus: "用「全资买下这家公司看未来现金流折现」的老板视角衡算价格与机会成本",
    checkpoints: [
      "把买股票当成买下整家公司，靠未来现金流回本是否划算",
      "与长期无风险回报及手里更懂的优质标的相比，机会成本是否占优",
      "现在如果手里全是现金，抛开历史买入价，还会不会买它",
    ],
    redLines: ["只因为股价跌了很多就觉得便宜，却不看未来现金流是否恶化", "为了等回本死扛平庸公司，忽略更好的机会成本"],
  },
  {
    id: "stop_doing_equanimity",
    title: "不为清单与平常心检查",
    focus: "对照「不为清单」排雷，检查是否存在杠杆、投机心态或情绪化决策",
    checkpoints: [
      "是否坚决不借钱、不加杠杆、不做空、不押注短期涨跌",
      "仓位是否与自身理解深度匹配，没有超出承受力的重仓赌博",
      "买入与持有是否保持平常心，不因短期涨幅或浮亏扰乱判断",
    ],
    redLines: ["触发不为清单：加杠杆、听消息追高、不懂却重仓", "发现是个坑还在不断往下挖、用补仓掩盖判断错误"],
  },
];

const MUNGER_DIMENSIONS: readonly MasterDimensionSpec[] = [
  {
    id: "inversion_failure_paths",
    title: "逆向思考：怎么会亏大钱",
    focus: "反过来想——在寻找看多理由之前，先穷举让这笔投资彻底失败的致命路径",
    checkpoints: [
      "哪些行业变革、技术替代或监管变化会在几年内摧毁核心利润",
      "最坏情况下，债务、现金流或客户集中度会不会导致不可逆亏损",
      "如果五年后回头看这是一次惨痛失败，最可能的原因是什么",
    ],
    redLines: ["存在难以规避的致命尾部风险却被乐观叙事轻描淡写", "商业模式依赖单一脆弱假设，一旦断裂无路可退"],
  },
  {
    id: "mental_models_moat",
    title: "多元思维模型与竞争优势",
    focus: "跨学科审视规模效应、网络效应、转换成本、生态位与护城河的耐久性",
    checkpoints: [
      "能否从经济学、心理学、工程与生态竞争多个维度交叉印证优势",
      "竞争优势是随时间自我强化（叠加放大效应），还是在缓慢侵蚀",
      "行业里竞争对手的理性反应会如何改变现有格局",
    ],
    redLines: ["只拿单一指标或单一叙事自圆其说，缺乏多维度交叉印证", "看似繁荣实则建立在补贴或不可持续的周期红利上"],
  },
  {
    id: "incentives_governance",
    title: "激励机制与管理层行为",
    focus: "「告诉我激励是什么，我就告诉你结果是什么」——穿透口号看利益绑定",
    checkpoints: [
      "高管薪酬、股权激励与考核指标是否真正鼓励长期每股价值增长",
      "渠道、销售、供应商与公司之间是否存在激励错配或短期透支",
      "管理层在资本配置上是否表现出罕见的理性与克制",
    ],
    redLines: ["激励机制奖励规模扩张或短期股价而非长期资本回报", "管理层言行不一，口头讲长期主义却频繁减持或盲目并购"],
  },
  {
    id: "wonderful_business_fair_price",
    title: "好公司合理价与长期复利",
    focus: "辨别「合理价格的卓越公司」与「看似便宜的平庸烟蒂」",
    checkpoints: [
      "长期净资产与投入资本回报率是否足以撑起多年复利",
      "当前价格是否合理，避免为成长支付过高的容错成本",
      "与手里现有或备选的更优机会相比，是否值得占用宝贵仓位",
    ],
    redLines: ["陷入便宜但护城河持续恶化的价值陷阱", "为热门高景气支付毫无容错空间的极端估值"],
  },
  {
    id: "psychological_bias_check",
    title: "心理误判与持仓偏误自查",
    focus: "对照人类误判心理学，检查用户当前持仓和逻辑是否暗藏认知偏差",
    checkpoints: [
      "是否存在确认偏误：只收集支持看多的消息，回避反面证据",
      "是否存在承诺一致、沉没成本或锚定历史成本价的心理负担",
      "是否受到从众心理、权威光环或近期涨跌情绪的影响",
    ],
    redLines: ["没有写清可检验的证伪条件，陷入自我强化的乐观叙事", "因为已经持有或已经浮亏而不愿重新客观审视"],
  },
];

const LYNCH_CORE_QUESTIONS: readonly string[] = [
  "这家公司属于六大企业分类中的哪一类，用这把尺子量估值是否合适？",
  "它的盈利增速、资产负债和现金流，是否真的支持当前的市盈率水平？",
  "支撑持有的核心故事有没有发生变化，证伪条件有没有被触发？",
];

const BUFFETT_CORE_QUESTIONS: readonly string[] = [
  "这门生意是否真正在我的能力圈里，十年后的行业格局是否清晰可预测？",
  "它拥有什么难以复制的护城河，能把利润持续转化为真实的所有者盈余？",
  "管理层如何配置留存收益，当前价格相对保守内在价值是否留有安全边际？",
];

const DUAN_CORE_QUESTIONS: readonly string[] = [
  "我真的看懂这家公司了吗？如果股价腰斩、市场关闭多年，我还能安心持有吗？",
  "按「对的生意、对的人、对的价格」顺序审视，商业模式和企业文化是否过关？",
  "它有没有踩中「不为清单」里的任何一条？拿全资买下公司的老板视角算机会成本划算吗？",
];

const MUNGER_CORE_QUESTIONS: readonly string[] = [
  "先反过来想：这笔投资最可能因为什么原因亏大钱，有没有无法承受的致命路径？",
  "用多元思维模型交叉审视，它的竞争优势、激励机制和长期复利能力是否经得起推敲？",
  "我的持仓逻辑里有没有确认偏误、沉没成本或从众心理，哪条反证最值得警惕？",
];

const LYNCH_VETO_ITEMS: readonly string[] = [
  "盲目多元化收购拖累主业（多元恶化）",
  "高杠杆叠加经营现金流转弱",
  "买入核心故事已经失效却仍不修正判断",
];

const BUFFETT_VETO_ITEMS: readonly string[] = [
  "商业模式超出能力圈、长期赚钱路径无法合理推演",
  "高资本消耗且缺乏定价权，账面利润无法转化为真实自由现金流",
  "管理层治理失信或热衷稀释股东价值的低效并购",
  "高杠杆导致行业逆风时面临永久性本金损失",
];

const DUAN_VETO_ITEMS: readonly string[] = [
  "不懂不做：看不懂商业模式却靠听消息或追热点买入",
  "不加杠杆不做空：绝不用借来的钱或短线博弈心态买股票",
  "不碰没有差异化的价格战生意：产品不错但商业模式很差",
  "不为回本死扛：发现判断错了是个坑，立即停止继续往下挖",
];

const MUNGER_VETO_ITEMS: readonly string[] = [
  "存在未封堵的致命下行路径，一旦触发即导致永久性资本毁灭",
  "激励机制严重扭曲，管理层利益与长期小股东利益背道而驰",
  "只看表面低估值而忽视护城河持续瓦解的平庸公司",
  "缺乏清晰反论与证伪标准，落入确认偏误与自我催眠",
];

const LYNCH_STYLE = [...SHARED_STYLE_CONSTRAINTS, "紧密围绕企业分类、增长质量与估值匹配度展开，每个量化数字都给出明确账本出处。"];
const BUFFETT_STYLE = [
  ...SHARED_STYLE_CONSTRAINTS,
  "像审阅企业年报与并购备忘录一样克制务实，区分「有据支撑」「需重点核查」「数据不足」与「触发红线」。",
];
const DUAN_STYLE = [
  ...SHARED_STYLE_CONSTRAINTS,
  "直指商业本质，简洁直白，先排雷「不为清单」和能力圈，再按生意、人、价格的先后顺序给判断。",
];
const MUNGER_STYLE = [
  ...SHARED_STYLE_CONSTRAINTS,
  "坚持逆向思考，优先暴露最薄弱的环节、激励错配与心理偏误，不替用户找安慰理由。",
];

export const MASTER_PERSONAS: Readonly<Record<MasterId, MasterPersona>> = {
  lynch: {
    id: "lynch",
    name: "彼得·林奇",
    shortName: "林奇",
    subtitle: "成长股与十倍股",
    tagline: "按六大企业分类衡量盈利增速、财务质量与估值匹配度，结合日常可见的基本面线索持续跟踪。",
    focusTags: ["六大企业分类", "盈利增速与估值", "财务质量体检", "证伪条件核对"],
    engineKind: "lynch",
    actionLabel: "开始评估",
    checklistTitle: "林奇警示与证伪清单",
    coreQuestions: LYNCH_CORE_QUESTIONS,
    dimensions: LYNCH_DIMENSIONS,
    vetoItems: LYNCH_VETO_ITEMS,
    styleGuide: LYNCH_STYLE,
    promptTemplate: buildPromptTemplate({
      name: "彼得·林奇",
      subtitle: "成长股与十倍股",
      tagline: "按六大企业分类衡量盈利增速、财务质量与估值匹配度，结合日常可见的基本面线索持续跟踪。",
      coreQuestions: LYNCH_CORE_QUESTIONS,
      dimensions: LYNCH_DIMENSIONS,
      vetoItems: LYNCH_VETO_ITEMS,
      checklistTitle: "林奇警示与证伪清单",
      styleGuide: LYNCH_STYLE,
    }),
  },
  buffett: {
    id: "buffett",
    name: "沃伦·巴菲特",
    shortName: "巴菲特",
    subtitle: "护城河与长期复利",
    tagline: "先划清能力圈，再检验护城河、所有者盈余、资本配置与安全边际，重视反论与永久性亏损防线。",
    focusTags: ["能力圈边界", "护城河与定价权", "所有者盈余", "资本配置与安全边际"],
    engineKind: "structured",
    actionLabel: "请巴菲特评估",
    checklistTitle: "否决项与反论追问",
    coreQuestions: BUFFETT_CORE_QUESTIONS,
    dimensions: BUFFETT_DIMENSIONS,
    vetoItems: BUFFETT_VETO_ITEMS,
    styleGuide: BUFFETT_STYLE,
    promptTemplate: buildPromptTemplate({
      name: "沃伦·巴菲特",
      subtitle: "护城河与长期复利",
      tagline: "先划清能力圈，再检验护城河、所有者盈余、资本配置与安全边际，重视反论与永久性亏损防线。",
      coreQuestions: BUFFETT_CORE_QUESTIONS,
      dimensions: BUFFETT_DIMENSIONS,
      vetoItems: BUFFETT_VETO_ITEMS,
      checklistTitle: "否决项与反论追问",
      styleGuide: BUFFETT_STYLE,
    }),
  },
  duan: {
    id: "duan",
    name: "段永平",
    shortName: "段永平",
    subtitle: "对的生意与不为清单",
    tagline: "不懂不做，先守住「不为清单」，再按「对的生意大于对的人大于对的价格」和未来现金流折现做判断。",
    focusTags: ["对的生意与商业模式", "不为清单排雷", "本分与企业文化", "机会成本与平常心"],
    engineKind: "structured",
    actionLabel: "请段永平评估",
    checklistTitle: "不为清单与反论追问",
    coreQuestions: DUAN_CORE_QUESTIONS,
    dimensions: DUAN_DIMENSIONS,
    vetoItems: DUAN_VETO_ITEMS,
    styleGuide: DUAN_STYLE,
    promptTemplate: buildPromptTemplate({
      name: "段永平",
      subtitle: "对的生意与不为清单",
      tagline: "不懂不做，先守住「不为清单」，再按「对的生意大于对的人大于对的价格」和未来现金流折现做判断。",
      coreQuestions: DUAN_CORE_QUESTIONS,
      dimensions: DUAN_DIMENSIONS,
      vetoItems: DUAN_VETO_ITEMS,
      checklistTitle: "不为清单与反论追问",
      styleGuide: DUAN_STYLE,
    }),
  },
  munger: {
    id: "munger",
    name: "查理·芒格",
    shortName: "芒格",
    subtitle: "逆向思维与多元模型",
    tagline: "先反过来想这笔投资会怎么亏大钱，再用多元思维模型检验竞争优势、激励机制与心理误判。",
    focusTags: ["逆向风险推演", "多元思维模型", "激励机制审视", "心理误判自查"],
    engineKind: "structured",
    actionLabel: "请查理·芒格评估",
    checklistTitle: "逆向避坑与反论追问",
    coreQuestions: MUNGER_CORE_QUESTIONS,
    dimensions: MUNGER_DIMENSIONS,
    vetoItems: MUNGER_VETO_ITEMS,
    styleGuide: MUNGER_STYLE,
    promptTemplate: buildPromptTemplate({
      name: "查理·芒格",
      subtitle: "逆向思维与多元模型",
      tagline: "先反过来想这笔投资会怎么亏大钱，再用多元思维模型检验竞争优势、激励机制与心理误判。",
      coreQuestions: MUNGER_CORE_QUESTIONS,
      dimensions: MUNGER_DIMENSIONS,
      vetoItems: MUNGER_VETO_ITEMS,
      checklistTitle: "逆向避坑与反论追问",
      styleGuide: MUNGER_STYLE,
    }),
  },
};

export function isMasterId(value: unknown): value is MasterId {
  return typeof value === "string" && (MASTER_IDS as readonly string[]).includes(value);
}

export function isNonLynchMasterId(value: unknown): value is NonLynchMasterId {
  return typeof value === "string" && (NON_LYNCH_MASTER_IDS as readonly string[]).includes(value);
}

export function getMasterPersona(id: MasterId): MasterPersona {
  return MASTER_PERSONAS[id];
}

export function toMasterSummary(persona: MasterPersona): MasterPersonaSummary {
  return {
    id: persona.id,
    name: persona.name,
    shortName: persona.shortName,
    subtitle: persona.subtitle,
    tagline: persona.tagline,
    focusTags: persona.focusTags,
    engineKind: persona.engineKind,
    usesLynchCategory: persona.engineKind === "lynch",
    actionLabel: persona.actionLabel,
    checklistTitle: persona.checklistTitle,
    coreQuestions: persona.coreQuestions,
    dimensions: persona.dimensions.map((d) => ({
      id: d.id,
      title: d.title,
      focus: d.focus,
    })),
  };
}

export function listMasterSummaries(): readonly MasterPersonaSummary[] {
  return MASTER_IDS.map((id) => toMasterSummary(MASTER_PERSONAS[id]));
}
