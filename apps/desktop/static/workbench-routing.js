const WORKBENCH_PAGES = Object.freeze({
  portfolio: "持仓与变化",
  screenshot: "截图导入",
  notes: "持仓逻辑",
  advisor: "投资顾问",
  sync: "同步",
  settings: "设置",
});

// biome-ignore lint/correctness/noUnusedVariables: called by workbench.js
function routeWorkbenchPrompt(input) {
  const text = input
    .normalize("NFKC")
    .trim()
    .replace(/[。.!！?？]+$/, "");
  const command = text.replace(/^(?:(?:请(?:你)?|麻烦(?:你)?|帮我|替我|为我|给我)\s*)+/, "");
  const isThesisQuestion =
    /(?:理由|逻辑|原因|标准|条件|依据|记录|明细)(?:是什么|有哪些|怎么样|吗)?$/.test(command) &&
    !/下单|下个单|挂单|撤单|调仓|执行交易|市价单|限价单|把[^。！？?]*(?:买|卖|清仓|平仓|仓位)|^(?:请|麻烦|帮我|替我|我要|我想)/.test(
      text,
    );
  if (
    !isThesisQuestion &&
    (/下单|下个单|挂单|撤单|调仓|市价单|限价单|执行交易|提交[买卖]单|止损|止盈|建仓|开仓|做空|做多|清仓|平仓|加仓|减仓|补仓|减持|增持/.test(
      command,
    ) ||
      /(?:^|[，,、；;。]|然后|再帮我|并且|并|马上|立刻|直接|帮我|替我|现在|想要|我想|我要|全部)\s*(?:买(?:入|进|点)?|卖(?:出|掉|了)?)/.test(
        command,
      ) ||
      /(?:买入|卖出|买点|卖了|卖掉)\s*(?:\d+\s*(?:股|手|份)|[^\s，,。！？?]+)/.test(command) ||
      /把[^。！？?]+(?:卖出|卖掉|卖了|买入|买进|清仓|平仓|换成.*(?:股票|基金)|仓位[^。！？?]*(?:降到|调到|提到|降为|调为|改成|减到|加到))/.test(
        command,
      ) ||
      /(?:^|\b)(?:buy|sell|short|place\s+(?:a|an|the)\s+order)\b/i.test(command))
  )
    return { type: "refuse", message: "我不能替你交易。chaosland 只做研究和记账，不提供下单、买入、卖出或调仓功能。" };

  if (/^(?:把刚才(?:那个|的视图)?换回来|撤销(?:刚才(?:的操作)?|上一次操作)?|恢复刚才的视图)$/.test(command)) {
    return { type: "undo" };
  }
  const group = /^(?:把(?:持仓|分组))?(?:改成|切换到|切换为)?\s*按\s*(标的|账户|市场|资产类别)\s*(?:合并|分组)?$/.exec(
    command,
  )?.[1];
  if (group) {
    const value = { 标的: "instrument", 账户: "account", 市场: "market", 资产类别: "assetClass" }[group];
    return { type: "view", key: "groupBy", value, label: group === "标的" ? "按标的合并" : `按${group}分组` };
  }
  const currency =
    /^(?:把币种)?(?:换成|换到|切换到|切换为|显示为|改成)\s*(人民币|美元|港币|港元|欧元|日元|CNY|USD|HKD|EUR|JPY)$/i.exec(
      command,
    )?.[1];
  if (currency) {
    const value =
      { 人民币: "CNY", 美元: "USD", 港币: "HKD", 港元: "HKD", 欧元: "EUR", 日元: "JPY" }[currency] ?? currency.toUpperCase();
    return {
      type: "view",
      key: "displayCurrency",
      value,
      label: `显示币种：${{ CNY: "人民币", USD: "美元", HKD: "港元", EUR: "欧元", JPY: "日元" }[value]}`,
    };
  }
  const date = /^(?:把日期)?(?:切到|切换到|切换为|查看|打开|改成)\s*(\d{4}-\d{2}-\d{2})(?:\s*的记录)?$/.exec(command)?.[1];
  if (date) return { type: "view", key: "date", value: date, label: `查看 ${date} 的记录` };
  const page = /^(?:打开|进入|切到|切换到|去)\s*(.+?)(?:页面|页)?$/.exec(command)?.[1];
  if (page) {
    const value =
      Object.keys(WORKBENCH_PAGES).find((id) => WORKBENCH_PAGES[id] === page) ??
      { 持仓: "portfolio", 上传截图: "screenshot", 同步与来源: "sync" }[page];
    if (typeof value === "string") return { type: "view", key: "tab", value, label: `打开${WORKBENCH_PAGES[value]}` };
  }
  if (/^(?:立即|立刻|马上|现在)?同步(?:一次|一下)?$/.test(command)) return { type: "action", command: "sync.trigger" };
  if (/^保存(?:刚才的|这份|上一份)?(?:林奇)?(?:评估|报告|评估报告)$/.test(command)) {
    return { type: "action", command: "advisor.saveLynch" };
  }
  const task =
    /^(?:给\s*(.*?)\s*)?(?:建|新增|添加|创建|安排|设置)(?:一个|一项)?\s*每天\s*(\d{1,2}:\d{2})\s*(?:的)?\s*林奇(?:定时)?评估(?:任务)?$/.exec(
      command,
    );
  if (task) return { type: "action", command: "advisor.tasks.add", target: task[1], time: task[2].padStart(5, "0") };
  const note = /^(?:给\s*(.*?)\s*)?(?:起草|生成|写)(?:一条|一份)?\s*持仓逻辑(?:修改)?建议$/.exec(command);
  if (note) return { type: "action", command: "notes.suggest", target: note[1] };
  const lynch =
    /^(?:评估|看看|算算|查看)\s*(.+?)\s*的\s*林奇(?:分数|评分|评估)$/.exec(command)?.[1] ??
    /^林奇评估\s*(.*?)$/.exec(command)?.[1] ??
    /^(.*?)\s*的\s*林奇(?:分数|评分)是多少$/.exec(command)?.[1];
  if (lynch !== undefined) return { type: "lynch", target: lynch };
  return { type: "ask" };
}

// biome-ignore lint/correctness/noUnusedVariables: called by workbench.js
async function applyWorkbenchView(route, adapter) {
  const previous = adapter.read(route.key);
  if (previous === route.value) return { status: "unchanged" };
  if (!(await adapter.write(route.key, route.value))) return { status: "failed" };
  return {
    status: "applied",
    undo: async () => {
      if (adapter.read(route.key) !== route.value) return false;
      return adapter.write(route.key, previous);
    },
  };
}
