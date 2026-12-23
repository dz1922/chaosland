// Holdings sent through the AI panel: screenshots, typed sentences and pasted tables become one draft shown as a card
// in the conversation. Every step goes through the same checks as the 截图导入 page, and nothing reaches the ledger
// before 「确认写入账本」. Everything here is built from real elements and plain text.

// ---------------------------------------------------------------------------------------------------------------
// What a message is (pure rules)
// ---------------------------------------------------------------------------------------------------------------

const BOUNDED_NUM = String.raw`\d{1,12}(?:,\d{3})*(?:\.\d{1,8})?`;
const HOLDING_QTY = new RegExp(
  `${BOUNDED_NUM}\\s*万?\\s*(?:股|份|枚|shares?\\b)|${BOUNDED_NUM}\\s*个?\\s*(?:BTC|ETH|SOL|USDT|USDC|比特币|以太坊)|(?:BTC|ETH|SOL)\\s*\\d`,
  "gi",
);
const HOLDING_AMOUNT =
  /(?:现价|市值|成本|均价|最新价|价值)\s*(?:[:=]|是|为|约)?\s*\D{0,4}\d|\d\s*万?\s*(?:美元|港元|港币|人民币|元)|[$¥]\s*\d/;
const HOLDING_RECORD_VERB = /录入|录一下|帮我录|导入|上传|登记|记一下|记录|添加|更新|再加|加一条|追加|补充/;
const HOLDING_VERB =
  /录入|录一下|帮我录|导入|上传|登记|记一下|记录|添加|更新|再加|加一条|追加|补充|我有|还有|持有|持仓|手里|手上/;
const HOLDING_COMMENTARY = /觉得|感觉|涨了|跌了|挺好|很好|不错|厉害|后悔|开心|难受|太贵|便宜|看好|看空/;
const HOLDING_QUESTION =
  /\?|多少|几股|几只|几个|怎么|如何|怎样|分析|评估|占比|涨跌|总结|为什么|为何|是否|是不是|有没有|能不能|可不可以|应该|该不该|值得|吗(?:$|[。!,])|呢(?:$|[。!])|哪|什么|如果|假如|要是|对比|比较|解释|介绍|提醒|预测|建议|目标价/;
const HOLDING_TRADE =
  /卖出|卖掉|买入(?!价|均价|成本)|买进|加仓|减仓|清仓|平仓|建仓|补仓|下单|挂单|止损|止盈|想买|要买|想卖|要卖|打算|计划|准备/;
const HOLDING_RULE = /\d\s*股?\s*(?:以上|以下|以内|之间)|超过|至少|不到/;
const CORRECTION_WORDS = /改为|改成|应该是|应为|其实是|其实有|更正为|写错/;
const TABLE_NAME = /^(?:(?:证券|股票|基金|产品|标的)?(?:名称|简称|代码)|标的|股票|证券|品种|name|symbol|ticker|security|code)$/i;
const TABLE_FIGURE =
  /^(?:(?:持仓|持股|证券|股份|当前|总)?(?:数量|股数|余额|份额)|持仓|持股|quantity|qty|shares|units|position|(?:持仓|最新|参考|总)?市值|market value|value|现价|最新价|市价|price|last)$/i;

const plainHoldings = (text) =>
  String(text ?? "")
    .normalize("NFKC")
    .trim();

function tableCells(line) {
  for (const by of [/\t/, /\|/, /,/, /\s{2,}/]) {
    const cells = line
      .trim()
      .replace(/^\||\|$/g, "")
      .split(by)
      .map((c) => c.trim());
    if (cells.filter(Boolean).length >= 3 || (by.source !== "," && cells.filter(Boolean).length >= 2)) return cells;
  }
  return line.trim().split(/\s+/);
}

const isTableHead = (line) => {
  const cells = tableCells(line).map((c) => c.replace(/\([^)]*\)/g, "").trim());
  return cells.length >= 2 && cells.some((c) => TABLE_NAME.test(c)) && cells.some((c) => TABLE_FIGURE.test(c));
};
/** A name first and then only figures. */
const isTableRow = (line) => {
  const cells = tableCells(line).filter(Boolean);
  const figures = cells.filter((c) => /^[-+$¥]?\s*[\d.,]+\s*(?:万|亿|%|股|份|元|美元|港元|港币|人民币|[A-Z]{3,4})*$/i.test(c));
  return cells.length >= 3 && figures.length >= 2 && cells.length - figures.length >= 1 && !/^\d/.test(cells[0] ?? "");
};

/** Whether the text holds a pasted holdings table: a head line with rows below it, or several rows of figures. */
function hasHoldingsTable(text) {
  const lines = plainHoldings(text)
    .split(/\r?\n/)
    .filter((l) => l.trim());
  const head = lines.findIndex(isTableHead);
  if (head >= 0 && lines.slice(head + 1).some((l) => /\d/.test(l) && tableCells(l).length >= 2)) return true;
  return lines.filter(isTableRow).length >= 2;
}

/** Holdings the user tells or pastes to be recorded. Questions, trades, opinions and conditions never count. */
function detectChatHoldingsUpload(text) {
  const all = plainHoldings(text);
  if (!all) return false;
  if (hasHoldingsTable(all)) {
    const words = all.split(/\r?\n/).filter((l) => !isTableHead(l) && !isTableRow(l) && !/\d/.test(l));
    return !words.some((l) => HOLDING_QUESTION.test(l));
  }
  if (HOLDING_QUESTION.test(all) || HOLDING_TRADE.test(all) || HOLDING_RULE.test(all) || CORRECTION_WORDS.test(all)) return false;
  const count = (all.match(HOLDING_QTY) ?? []).length;
  if (count === 0) return false;
  if (count >= 2 || HOLDING_RECORD_VERB.test(all) || HOLDING_AMOUNT.test(all)) return true;
  if (HOLDING_COMMENTARY.test(all)) return false;
  if (HOLDING_VERB.test(all)) return true;
  // 「腾讯 300 股」 on its own.
  return /^[^\s,。]{1,20}\s*[:,]?\s*\d{1,12}(?:,\d{3})*(?:\.\d{1,8})?\s*万?\s*(?:股|份)[。!]?$/.test(all);
}

const ACCOUNT_MOVE =
  /^(?:请|麻烦)?(?:帮我)?(?:把)?((?:它们?|这些|这份|草稿|持仓|目标账户|账户|账号)?)(?:都|全部)?(?:改到|改成|改为|换到|换成|切到|切换到|切换成|放到|放进|放在|记到|记在|录到|录入到|存到|算到|移到|归到)\s*(.+?)$/;

/**
 * The account named by 「改到平安证券账户」 (or matching an existing account name), or null when the sentence is about
 * something else. Never invents a brand-new account from casual verbs like 「放到明天再说」 without 「账户/账号」.
 */
function movedAccount(text, existingLabels = []) {
  const match = ACCOUNT_MOVE.exec(text.replace(/[。!]+$/, ""));
  const subject = match?.[1] ?? "";
  const target = match?.[2];
  if (!target || /[,，;；。]/.test(target)) return null;
  const said =
    /(?:账户|账号)(?:里|下|中|上)?(?:去|吧)?$/.test(target) ||
    /^(?:账户|账号)/.test(target) ||
    /^(?:目标)?(?:账户|账号)$/.test(subject);
  const label = target
    .replace(/^(?:账户|账号)\s*/, "")
    .replace(/(?:去|吧|了)+$/, "")
    .replace(/(?:里面|里|下|中|上)$/, "")
    .replace(/的?(?:账户|账号)$/, "")
    .trim();
  if (label.length < 2 || label.length > 40 || /^[\d.,\s]+(?:股|份|元)?$/.test(label)) return null;
  const pages = typeof WORKBENCH_PAGES === "undefined" ? [] : Object.values(WORKBENCH_PAGES);
  if (!said && /改成|改为|换成|切换成/.test(text)) return null;
  if (!said && (pages.includes(label) || /币|元$|^按|^(?:USD|CNY|HKD|EUR|JPY)$|\d/.test(label))) return null;
  const norm = (s) => plainHoldings(s).toLowerCase();
  const matchedExisting = existingLabels.find((a) => norm(a) === norm(label));
  if (!said && !matchedExisting) return null;
  return matchedExisting ?? label;
}

/**
 * What a message means while a holdings draft is open in the conversation: another account, more rows, or a correction.
 * Anything else (null) is an ordinary question. `names` are the holdings already in the draft.
 */
function detectChatDraftFollowUp(text, names = [], existingLabels = []) {
  const all = plainHoldings(text);
  if (!all) return null;
  if (hasHoldingsTable(all)) return detectChatHoldingsUpload(all) ? { kind: "rows" } : null;
  if (HOLDING_QUESTION.test(all.replace(/应该是/g, "")) || HOLDING_TRADE.test(all)) return null;
  const oneLine = !/\n/.test(all);
  if (oneLine && all.length <= 80) {
    const label = movedAccount(all, existingLabels);
    if (label) return { kind: "account", label };
  }
  if (oneLine && all.length <= 200) {
    if (CORRECTION_WORDS.test(all) && /(?:改为|改成|是|应为|有|更正为)\s*\S/.test(all)) return { kind: "correction" };
    if (
      /(?:数量|股数|现价|最新价|价格|市值|成本价?|币种|名称)\s*(?:是|为|=)\s*\S+$/.test(all) &&
      !(all.match(HOLDING_QTY) ?? []).length
    )
      return { kind: "correction" };
    // 「腾讯是 300 股」: only a correction when that holding is in the draft.
    const said = /^(?:把|将)?(.+?)(?:是|有)\s*[\d,.]+\s*股[。!]?$/.exec(all)?.[1]?.trim();
    if (said && names.some((n) => n === said || n.includes(said))) return { kind: "correction" };
  }
  if (detectChatHoldingsUpload(all)) return { kind: "rows" };
  return null;
}

const KNOWN_BROKERS =
  /富途牛牛|富途|老虎证券|老虎|盈透证券|盈透|长桥证券|长桥|雪盈证券|雪盈|嘉信理财|嘉信|东方财富|同花顺|币安|欧易|支付宝|天天基金/;

/** The account named next to holdings or screenshots, or null. Existing manual accounts are looked for first. */
function chatAccountHint(text, labels = []) {
  const all = plainHoldings(text);
  if (!all) return null;
  const lead = all.split(/\n/)[0] ?? "";
  const beforeFigures = lead.split(/\d/)[0] ?? "";
  const known = [...labels]
    .sort((a, b) => b.length - a.length)
    .find((l) => l.trim().length >= 2 && beforeFigures.toLowerCase().includes(plainHoldings(l).toLowerCase()));
  if (known) return known;
  const words = beforeFigures
    .replace(
      /^(?:请|麻烦)?(?:帮我|给我|替我)?(?:把)?(?:录入|导入|上传|更新|添加|登记|记录|录|记)?(?:一下)?(?:这是|以下是)?(?:我)?(?:的)?(?:在)?/,
      "",
    )
    .trim();
  const named = /^([\u4e00-\u9fa5A-Za-z]{2,16}?)的?(?:账户|账号)/.exec(words)?.[1];
  if (named) return named;
  const firm = /^[\u4e00-\u9fa5]{2,10}证券/.exec(words) ?? KNOWN_BROKERS.exec(words);
  if (!firm) return null;
  // 「中信证券 200 股」 or 「东方财富 100 股」 is a holding: a firm counts only when something about an account follows.
  const after = words.slice(firm.index + firm[0].length);
  return /\d/.test(lead) && !/[:的里上中有]|持仓|截图/.test(after) ? null : firm[0];
}

// ---------------------------------------------------------------------------------------------------------------
// The draft card
// ---------------------------------------------------------------------------------------------------------------

const DEFAULT_HOLDINGS_ACCOUNT = "手动持仓";
const DRAFT_CURRENCIES = [
  ["USD", "美元"],
  ["HKD", "港元"],
  ["CNY", "人民币"],
  ["EUR", "欧元"],
  ["JPY", "日元"],
  ["GBP", "英镑"],
  ["USDT", "USDT"],
];
const currencyName = (code) => DRAFT_CURRENCIES.find(([c]) => c === code)?.[1] ?? code;
const sameLabel = (a, b) => plainHoldings(a).toLowerCase() === plainHoldings(b).toLowerCase();
const openFindings = (row) => row.findings.filter((f) => !f.accepted);

/** Rows 「确认所有已就绪行」 may confirm: code confirmed by the user, nothing unclear, no reminder left to look at. */
function readyDraftRows(view) {
  return view.rows.filter(
    (row) =>
      row.status !== "confirmed" &&
      row.confirmedSymbol &&
      row.hardErrors === 0 &&
      !row.nameReview &&
      row.currency &&
      openFindings(row).length === 0 &&
      !row.cells.some((c) => c.needsReview),
  );
}

function draftSourceText(view) {
  const shots = view.pages.filter((p) => p.kind !== "text").length;
  const words = view.pages.filter((p) => p.kind === "text");
  const parts = [];
  if (shots > 0) parts.push(`${shots} 张截图`);
  if (words.length > 0) parts.push(`文字 ${words.reduce((sum, p) => sum + p.rowCount, 0)} 条`);
  const confirmed = view.rows.filter((r) => r.status === "confirmed").length;
  const from = parts.length > 0 ? `来自${parts.join("、")}` : "还没有识别到持仓";
  return `${from} · 共 ${view.rows.length} 行，已确认 ${confirmed} 行`;
}

/**
 * Runs the one holdings draft of the conversation and draws its card into `slot`. The draft is bound to the ledger it
 * was started in: after every wait it is checked again, and a switched ledger drops everything.
 */
// biome-ignore lint/correctness/noUnusedVariables: used by workbench.js
function createChatHoldings({ slot, guard, say, announce, locked, changed, reveal, committed }) {
  let work = null;

  const owns = (w) => work === w && formGuardCurrent(w.guard);
  const params = (w, extra) => ({ ...w.guard, draftId: w.view.draftId, ...extra });
  const tellPage = (kind, w) =>
    document.dispatchEvent(
      new CustomEvent("chaosland:shot-draft", {
        detail: { from: "chat", kind, draftId: w.view.draftId, guard: w.guard, view: w.view },
      }),
    );

  function close() {
    work = null;
    clear(slot);
    changed();
  }

  /** Runs one step on the draft; its result is only used while the same draft of the same ledger is still open. */
  async function step(w, words, fn) {
    if (!owns(w) || w.busy) return undefined;
    w.busy = true;
    w.stage = words;
    w.problem = "";
    render();
    changed();
    try {
      const result = await fn();
      return owns(w) ? result : undefined;
    } catch (err) {
      if (owns(w)) w.problem = extractFriendlyError(err);
      return undefined;
    } finally {
      if (owns(w)) {
        w.busy = false;
        w.stage = "";
        render();
        changed();
      }
    }
  }

  function take(w, view) {
    if (!view || !owns(w)) return;
    w.view = view;
    if (view.notice) w.notice = view.notice;
    announce(view.notice ?? "");
    tellPage("view", w);
  }

  /** One change to the open draft (confirm, edit, account…): its answer is the new view. */
  async function act(w, fn, words = "处理中…") {
    return step(w, words, async () => {
      w.notice = "";
      const view = await fn();
      take(w, view);
      return view;
    });
  }

  // ---- Starting and adding -------------------------------------------------------------------------------------------

  async function accountFor(w, words) {
    const { accounts } = await api.screenshot.accounts();
    if (!owns(w)) return null;
    w.accounts = accounts.filter((a) => a.manual);
    const hint = chatAccountHint(
      words,
      w.accounts.map((a) => a.label),
    );
    const same = hint
      ? w.accounts.find((a) => sameLabel(a.label, hint))
      : w.accounts.length === 1
        ? w.accounts[0]
        : w.accounts.find((a) => sameLabel(a.label, DEFAULT_HOLDINGS_ACCOUNT));
    return same ? { accountId: same.accountId } : { newAccountLabel: hint ?? DEFAULT_HOLDINGS_ACCOUNT };
  }

  async function refreshAccounts(w) {
    const result = await api.screenshot.accounts().catch(() => null);
    if (result && owns(w)) w.accounts = result.accounts.filter((a) => a.manual);
  }

  const readsAsHoldings = (words) =>
    detectChatHoldingsUpload(words) || (/\d/.test(words) && Boolean(detectChatDraftFollowUp(words)));

  /**
   * Sends pictures and / or words into the open draft, or into a new one. Resolves to the pictures that went in and
   * whether the words were taken, so the question box keeps whatever did not get through.
   */
  async function send({ words, pictures }) {
    const outcome = { done: [], textTaken: false };
    const g = guard();
    if (!formGuardCurrent(g) || work?.busy) return outcome;
    const fresh = !work;
    const w = work ?? {
      guard: g,
      view: null,
      accounts: [],
      question: words || `上传 ${pictures.length} 张持仓截图`,
      askedAt: new Date().toISOString(),
      clientId: crypto.randomUUID(),
      notice: "",
      problem: "",
      busy: false,
      stage: "",
      seen: new Set(),
      preview: null,
      asking: "",
    };
    work = w;
    say("");
    const problems = [];
    await step(w, pictures.length > 0 ? "正在准备截图…" : "正在读取文字…", async () => {
      w.notice = "";
      w.preview = null;
      w.asking = "";
      reveal();
      if (!w.view) {
        const account = await accountFor(w, words);
        if (!account || !owns(w)) return;
        const view = await api.screenshot.create({ ...w.guard, ...account });
        if (!owns(w)) return;
        w.view = view;
      }
      const notes = [];
      for (const [i, picture] of pictures.entries()) {
        w.stage = `正在识别第 ${i + 1} / ${pictures.length} 张截图，可能要一两分钟…`;
        render();
        try {
          const token = picture.token ?? (await handOver(picture.file, picture.name, w));
          if (!token || !owns(w)) return;
          const view = await api.screenshot.addFile(params(w, { fileToken: token }));
          if (!owns(w)) return;
          w.view = view;
          if (view.notice) notes.push(view.notice);
          outcome.done.push(picture);
        } catch (err) {
          if (!owns(w)) return;
          problems.push(`${picture.name}：${extractFriendlyError(err)}`);
        }
      }
      if (words && (pictures.length === 0 || readsAsHoldings(words))) {
        w.stage = "正在读取文字…";
        render();
        try {
          const view = await api.screenshot.addText(params(w, { text: words }));
          if (!owns(w)) return;
          w.view = view;
          if (view.notice) notes.push(view.notice);
          outcome.textTaken = true;
        } catch (err) {
          if (!owns(w)) return;
          problems.push(extractFriendlyError(err));
        }
      } else if (words) {
        // Non-holdings question typed alongside screenshots: keep it in the input box so the user's question is never lost.
        outcome.textTaken = false;
      }
      w.notice = [...new Set(notes)].join(" ");
      await refreshAccounts(w);
    });
    if (!owns(w)) return outcome;
    if (w.problem) problems.push(w.problem);
    w.problem = "";
    const empty = !w.view || (w.view.pages.length === 0 && w.view.pendingImages.length === 0);
    if (fresh && empty) {
      // Nothing usable came in: no empty card is left behind, and the user still has the words and pictures.
      const draft = w.view;
      if (draft) void api.screenshot.discard(params(w)).catch(() => {});
      close();
    } else {
      render();
      changed();
      tellPage("view", w);
      announce(w.notice || "持仓草稿已更新，请逐行核对");
      reveal();
    }
    if (problems.length > 0) say(problems.join("；"));
    return outcome;
  }

  /** A pasted or dropped picture: only its bytes are handed over, never where it is. */
  async function handOver(file, name, w) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!owns(w)) return null;
    const registered = await api.screenshot.dropImage({ ...w.guard, name, bytes });
    return registered.token;
  }

  /** Handles a sentence about the open draft. Resolves to true when it was understood and carried out. */
  async function follow(kind, words) {
    const w = work;
    if (!w?.view || !owns(w) || w.busy) return false;
    say("");
    if (kind.kind === "rows") return (await send({ words, pictures: [] })).textTaken;
    if (kind.kind === "account") return changeAccount(w, { newAccountLabel: kind.label });
    const preview = await step(w, "正在核对修正…", () => api.screenshot.previewCorrection(params(w, { text: words })));
    if (!preview) return false;
    w.preview = preview.kind === "patch" ? preview : null;
    w.asking = preview.kind === "patch" ? "" : preview.message;
    render();
    announce(preview.kind === "patch" ? "请确认是否应用这处修改" : preview.message);
    reveal(true);
    return preview.kind === "patch";
  }

  /** A name that matches an existing manual account (exact, or stripping a trailing 「账户/账号」) points there. */
  async function changeAccount(w, target) {
    const stripSuffix = (s) =>
      plainHoldings(s)
        .replace(/的?(?:账户|账号)$/, "")
        .trim();
    const near = target.newAccountLabel
      ? (w.accounts.find((a) => sameLabel(a.label, target.newAccountLabel)) ??
        only(w.accounts.filter((a) => sameLabel(stripSuffix(a.label), stripSuffix(target.newAccountLabel)))))
      : null;
    const view = await act(w, async () => {
      const next = await api.screenshot.setAccount(params(w, near ? { accountId: near.accountId } : target));
      await refreshAccounts(w);
      return next;
    });
    return Boolean(view);
  }
  const only = (list) => (list.length === 1 ? list[0] : null);

  // ---- Finishing -----------------------------------------------------------------------------------------------------

  async function commit(w) {
    if (locked()) {
      say("请等上一条回复完成后再写入");
      return;
    }
    const result = await step(w, "正在写入账本…", () => api.screenshot.commit(params(w)));
    if (!result) return;
    tellPage("committed", w);
    close();
    showToast("持仓已写入账本");
    state.selectedDate = null;
    void refreshPortfolio({ date: null });
    committed({ question: w.question, askedAt: w.askedAt, clientId: w.clientId, message: result.message }, w.guard);
  }

  async function discard(w) {
    const result = await step(w, "正在放弃…", () => api.screenshot.discard(params(w)));
    if (!result) return;
    tellPage("discarded", w);
    close();
    say("已放弃这份草稿，账本未变");
  }

  async function confirmReady(w) {
    const lines = readyDraftRows(w.view).map((r) => r.lineNo);
    await step(w, "正在逐行确认…", async () => {
      w.notice = "";
      for (const lineNo of lines) {
        // Checked again before every row: an earlier confirmation may have brought up something new.
        if (!readyDraftRows(w.view).some((r) => r.lineNo === lineNo)) continue;
        const view = await api.screenshot.confirmRow(params(w, { lineNo, acceptChecks: [] }));
        if (!owns(w)) return;
        w.view = view;
      }
      tellPage("view", w);
    });
  }

  // ---- Drawing -------------------------------------------------------------------------------------------------------

  /** A button of the card; `key` lets the keyboard focus stay where it was after the card is drawn again. */
  function button(w, className, label, key, onClick, disabled = false) {
    const node = chatButton(className, label, onClick, disabled || w.busy);
    node.dataset.focusKey = key;
    // Enter still held down from sending the message must never confirm anything.
    node.addEventListener("keydown", (event) => {
      if (event.repeat) event.preventDefault();
    });
    return node;
  }

  function accountBox(w) {
    const box = create("div", "holdings-account");
    const label = create("label", "holdings-account-label", "录入到");
    const select = create("select", "form-control");
    select.id = "chat-holdings-account";
    label.htmlFor = select.id;
    select.dataset.focusKey = "account";
    for (const account of w.accounts) {
      const option = create("option", "", account.label);
      option.value = String(account.accountId);
      select.append(option);
    }
    const currentValue = w.view.accountId !== null ? String(w.view.accountId) : "__pending__";
    if (w.view.accountId === null || !w.accounts.some((a) => a.accountId === w.view.accountId)) {
      const current = create("option", "", w.view.accountIsNew ? `${w.view.accountLabel}（写入时新建）` : w.view.accountLabel);
      current.value = currentValue;
      select.append(current);
    }
    const other = create("option", "", "新账户…");
    other.value = "";
    select.append(other);
    select.value = currentValue;
    select.disabled = w.busy;
    const name = create("input", "form-control");
    name.placeholder = "新账户名";
    name.maxLength = 40;
    name.hidden = true;
    name.disabled = w.busy;
    name.setAttribute("aria-label", "新账户名");
    const go = button(w, "secondary-btn small-btn", "切换", "account-go", () => {
      const label = name.value.trim();
      if (select.value && select.value !== "__pending__") void changeAccount(w, { accountId: Number(select.value) });
      else if (label) void act(w, () => api.screenshot.setAccount(params(w, { newAccountLabel: label })).then(withAccounts(w)));
      else say("请填写新账户名");
    });
    go.hidden = true;
    select.addEventListener("change", () => {
      name.hidden = select.value !== "";
      go.hidden = select.value === currentValue;
      if (!name.hidden) name.focus();
    });
    name.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();
      go.click();
    });
    box.append(label, select, name, go);
    if (w.view.suggestedAccountLabel) {
      const hint = create("p", "hint-text holdings-suggested", `文字里写的是「${w.view.suggestedAccountLabel}」`);
      hint.append(
        button(
          w,
          "link-btn",
          "改用这个账户",
          "account-hint",
          () => void changeAccount(w, { newAccountLabel: w.view.suggestedAccountLabel }),
        ),
      );
      box.append(hint);
    }
    return box;
  }
  const withAccounts = (w) => async (view) => {
    await refreshAccounts(w);
    return view;
  };

  function finding(w, f, key, onAccept) {
    const item = create("div", `finding finding-${f.severity}${f.accepted ? " is-accepted" : ""}`);
    item.append(create("span", "", f.message));
    if (f.accepted) item.append(create("span", "accepted-tag", "已核对"));
    else if (f.waivable) item.append(button(w, "secondary-btn small-btn", "我核对过了", key, onAccept));
    return item;
  }

  function cellBox(w, row, cell) {
    const box = create("span", "holdings-cell");
    box.append(create("span", "holdings-cell-label", cell.label));
    const flag = cell.needsReview ? " needs-review" : "";
    const show = button(w, `num-btn tabular shot-cell${flag}`, cell.display, `cell-${row.lineNo}-${cell.field}`, () => edit());
    show.title = "点击修改";
    show.setAttribute("aria-label", `${row.name}的${cell.label}：${cell.display}，点击修改`);
    box.append(show);
    if (cell.inferred) box.append(create("span", "holdings-tag", "推算"));
    function edit() {
      const input = create("input", "form-control cell-input");
      input.value = cell.value ?? "";
      input.maxLength = 40;
      input.setAttribute("aria-label", `修改${row.name}的${cell.label}`);
      let done = false;
      const finish = (save) => {
        if (done || drawing) return;
        done = true;
        const value = input.value.trim();
        if (!save || !value || value === (cell.value ?? "") || !owns(w) || w.busy) {
          if (owns(w)) render();
          return;
        }
        void act(w, () =>
          api.screenshot.edit(params(w, { lineNo: row.lineNo, field: cell.field, expectedOldValue: cell.value, value })),
        );
      };
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && !event.isComposing) {
          event.preventDefault();
          finish(true);
        } else if (event.key === "Escape") {
          event.stopPropagation();
          finish(false);
        }
      });
      input.addEventListener("blur", () => finish(true));
      box.replaceChildren(create("span", "holdings-cell-label", cell.label), input);
      input.focus();
    }
    return box;
  }

  function currencyBox(w, row) {
    const box = create("span", "holdings-cell");
    box.append(create("span", "holdings-cell-label", "币种"));
    const select = create("select", `form-control holdings-currency${row.currency ? "" : " needs-review"}`);
    select.dataset.focusKey = `currency-${row.lineNo}`;
    select.setAttribute("aria-label", `${row.name}的币种`);
    if (!row.currency) {
      const none = create("option", "", "待确认");
      none.value = "";
      select.append(none);
    }
    const codes = DRAFT_CURRENCIES.map(([code]) => code);
    for (const code of row.currency && !codes.includes(row.currency) ? [row.currency, ...codes] : codes) {
      const option = create("option", "", currencyName(code));
      option.value = code;
      select.append(option);
    }
    select.value = row.currency ?? "";
    select.disabled = w.busy;
    select.addEventListener("change", () => {
      const value = select.value;
      if (!value || value === row.currency) return;
      void act(w, () =>
        api.screenshot.edit(
          params(w, { lineNo: row.lineNo, field: "currency", expectedOldValue: row.currencyText ?? null, value }),
        ),
      );
    });
    box.append(select);
    return box;
  }

  function codeBox(w, row) {
    const box = create("div", "holdings-codes");
    if (row.confirmedSymbol) {
      box.append(create("span", "code-confirmed", `代码 ${row.confirmedSymbol}`));
      return box;
    }
    for (const c of row.candidates) {
      const pick = button(
        w,
        "candidate-btn",
        `${c.symbol} · ${c.name}`,
        `code-${row.lineNo}-${c.key}`,
        () => void act(w, () => api.screenshot.confirmInstrument(params(w, { lineNo: row.lineNo, key: c.key }))),
      );
      pick.dataset.candidateKey = c.key;
      pick.title = `${c.marketLabel}，${c.confidenceLabel}，点击确认`;
      box.append(pick);
    }
    const input = create("input", "form-control code-input");
    input.placeholder = row.candidates.length > 0 ? "或填写代码" : "填写代码";
    input.maxLength = 32;
    input.disabled = w.busy;
    input.dataset.focusKey = `code-input-${row.lineNo}`;
    input.setAttribute("aria-label", `填写${row.name}的代码`);
    const save = () => {
      const code = input.value.trim();
      if (code) void act(w, () => api.screenshot.confirmInstrument(params(w, { lineNo: row.lineNo, code })));
    };
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();
      save();
    });
    box.append(input, button(w, "secondary-btn small-btn", "确认代码", `code-save-${row.lineNo}`, save));
    return box;
  }

  function rowBox(w, row) {
    const box = create("li", `holdings-row status-${row.status}`);
    box.dataset.lineNo = String(row.lineNo);
    const head = create("div", "holdings-row-head");
    const name = create("span", "holdings-row-name", row.name);
    head.append(name);
    if (row.nameReview) head.append(create("span", "pending-pill", "名称待确认"));
    head.append(
      create("span", "cell-sub", `${row.marketLabel} · 来自${row.sourcesLabel}`),
      create("span", `status-pill status-${row.status}`, row.statusLabel),
    );
    box.append(head, codeBox(w, row));
    const cells = create("div", "holdings-cells");
    for (const cell of row.cells) cells.append(cellBox(w, row, cell));
    cells.append(currencyBox(w, row));
    box.append(cells);
    // A reminder counts as looked at only for exactly the words shown (they contain the figures).
    const key = (f) => `${row.lineNo}|${f.checkId}|${f.message}`;
    const findings = row.findings.map((f) => ({ ...f, accepted: f.accepted || (f.waivable && w.seen.has(key(f))) }));
    for (const f of findings) {
      box.append(
        finding(w, f, `finding-${key(f)}`, () => {
          w.seen.add(key(f));
          render();
        }),
      );
    }
    if (row.status !== "confirmed") {
      const left = findings.some((f) => f.waivable && !f.accepted);
      const why = !row.confirmedSymbol
        ? "先确认代码"
        : row.hardErrors > 0
          ? "先补全或修正标红的内容"
          : left
            ? "先看过上面的提醒"
            : "";
      const confirm = button(
        w,
        "secondary-btn small-btn holdings-confirm-row",
        "确认此行",
        `row-${row.lineNo}`,
        () =>
          void act(w, () =>
            api.screenshot.confirmRow(
              params(w, { lineNo: row.lineNo, acceptChecks: findings.filter((f) => f.waivable).map((f) => f.checkId) }),
            ),
          ),
        why !== "",
      );
      const line = create("div", "holdings-row-actions");
      if (why) line.append(create("span", "hint-text", why));
      line.append(confirm);
      box.append(line);
    }
    return box;
  }

  function pendingBox(w) {
    const box = create("div", "holdings-pending");
    for (const image of w.view.pendingImages) {
      const item = create("div", "finding finding-warning");
      item.append(
        create("span", "", `${image.label}：没能自动识别，请展开完整核对页对照录入`),
        button(
          w,
          "secondary-btn small-btn",
          "移除",
          `pending-${image.imageId}`,
          () => void act(w, () => api.screenshot.removeImage(params(w, { imageId: image.imageId }))),
        ),
      );
      box.append(item);
    }
    return box;
  }

  function previewBox(w) {
    const p = w.preview;
    const box = create("div", "holdings-preview");
    const line = create("p", "", `「${p.rowName}」的${p.fieldLabel}：${p.before} → ${p.after}`);
    const actions = create("div", "form-actions");
    actions.append(
      button(
        w,
        "primary-btn small-btn",
        "应用修改",
        "preview-apply",
        () =>
          void act(w, () => {
            w.preview = null;
            return api.screenshot.applyCorrection(params(w, { previewId: p.previewId }));
          }),
      ),
      button(w, "secondary-btn small-btn", "取消", "preview-cancel", () => {
        w.preview = null;
        render();
      }),
    );
    box.append(line, actions);
    return box;
  }

  function fill(w, body) {
    const head = create("div", "holdings-head");
    head.append(create("strong", "", "持仓入账草稿"));
    body.append(head);
    if (w.busy && w.stage) {
      const stage = create("p", "ai-waiting holdings-stage", w.stage);
      body.append(stage);
    }
    if (!w.view) return;
    const { view } = w;
    body.append(create("p", "hint-text holdings-source", draftSourceText(view)), accountBox(w));
    if (w.notice) body.append(create("p", "holdings-notice", w.notice));
    if (w.problem) {
      const problem = create("p", "ai-problem holdings-problem", w.problem);
      problem.setAttribute("role", "alert");
      body.append(problem);
    }
    if (view.pendingImages.length > 0) body.append(pendingBox(w));
    for (const words of view.mergeNotices) body.append(create("p", "hint-text", words));
    if (view.rows.length > 0) {
      const rows = create("ul", "holdings-rows");
      rows.setAttribute("aria-label", "待核对的持仓");
      for (const row of view.rows) rows.append(rowBox(w, row));
      body.append(rows);
    }
    for (const f of view.draftFindings) {
      body.append(
        finding(
          w,
          f,
          `draft-${f.checkId}`,
          () => void act(w, () => api.screenshot.acceptChecks(params(w, { checkIds: [f.checkId] }))),
        ),
      );
    }
    const ready = readyDraftRows(view).length;
    if (view.rows.some((r) => r.status !== "confirmed")) {
      body.append(
        button(
          w,
          "secondary-btn small-btn holdings-confirm-ready",
          ready > 0 ? `确认所有已就绪行（${ready}）` : "确认所有已就绪行",
          "ready",
          () => void confirmReady(w),
          ready === 0,
        ),
      );
    }
    if (w.preview) body.append(previewBox(w));
    if (w.asking) body.append(create("p", "holdings-notice", w.asking));
    if (!view.canCommit && view.commitBlockers.length > 0) {
      const left = view.commitBlockers.length - 3;
      const list = create("ul", "hint-list holdings-blockers");
      for (const words of view.commitBlockers.slice(0, 3)) list.append(create("li", "", words));
      if (left > 0) list.append(create("li", "", `还有 ${left} 处要处理`));
      body.append(list);
    }
    if (view.sameNameAsSyncedAccount) {
      const warn = create("div", "finding finding-warning holdings-synced-warning");
      warn.append(
        create(
          "span",
          "",
          `提醒：已存在名为「${view.accountLabel}」的自动同步账户，手动录入同名账户可能导致总资产重复计算，建议换一个账户名。`,
        ),
      );
      body.append(warn);
    }
    if (view.existingHoldingsCount > 0) {
      const warn = create("div", "finding finding-warning holdings-replace-warning");
      warn.append(
        create(
          "span",
          "",
          `注意：「${view.accountLabel}」当前已有 ${view.existingHoldingsCount} 条持仓，写入后会用本次核对的 ${view.rows.length} 行替换该账户的当前持仓列表（历史快照完整保留）。如需保留原有标的，请一并录入或切换到新账户。`,
        ),
      );
      body.append(warn);
    }
    const actions = create("div", "form-actions holdings-actions");
    const commitLabel = view.existingHoldingsCount > 0 ? "确认替换并写入账本" : "确认写入账本";
    actions.append(
      button(w, "primary-btn small-btn holdings-commit", commitLabel, "commit", () => void commit(w), !view.canCommit),
      button(
        w,
        "secondary-btn small-btn holdings-expand",
        "展开完整核对页",
        "expand",
        () => void openShotDraftInPage(view.draftId, w.guard).catch((err) => say(extractFriendlyError(err))),
      ),
      button(w, "ghost-btn holdings-discard", "放弃草稿", "discard", () => void discard(w)),
    );
    body.append(actions, create("p", "hint-text", "也可以直接在下面说，例如「腾讯其实是 300 股」「改到招行账户」。"));
  }

  let card = null;
  /** True while the card is drawn again: an edit box that disappears then must not send what was half typed. */
  let drawing = false;
  function render() {
    const w = work;
    if (!w) return;
    const active = document.activeElement;
    const key = card && active && card.body.contains(active) ? active.dataset.focusKey : undefined;
    if (card?.of !== w) {
      clear(slot);
      const made = chatCard("assistant", w.askedAt);
      made.card.classList.add("holdings-card");
      card = { of: w, body: made.body };
      slot.append(questionCard(w.question, w.askedAt), made.card);
    }
    card.body.setAttribute("aria-busy", String(w.busy));
    drawing = true;
    clear(card.body);
    drawing = false;
    fill(w, card.body);
    if (key === undefined) return;
    const again = Array.from(card.body.querySelectorAll("[data-focus-key]")).find((n) => n.dataset.focusKey === key);
    if (again && !again.disabled) again.focus();
  }

  // The same draft opened on the full page: what is done there shows here at once.
  document.addEventListener("chaosland:shot-draft", (event) => {
    const { from, kind, draftId, view, result } = event.detail;
    const w = work;
    if (from !== "page" || !w?.view || w.view.draftId !== draftId || !formGuardCurrent(w.guard)) return;
    if (kind === "view") {
      if (view === w.view) return;
      w.view = view;
      w.notice = view.notice ?? "";
      w.preview = null;
      render();
      changed();
      return;
    }
    close();
    if (kind === "committed") {
      committed({ question: w.question, askedAt: w.askedAt, clientId: w.clientId, message: result.message }, w.guard);
    } else say("已放弃这份草稿，账本未变");
  });

  return {
    send,
    follow,
    active: () => work !== null,
    busy: () => work?.busy === true,
    names: () => (work?.view?.rows ?? []).flatMap((r) => [r.name, ...(r.confirmedName ? [r.confirmedName] : [])]),
    accountLabels: () => (work?.accounts ?? []).map((a) => a.label),
    wipe() {
      work = null;
      card = null;
      clear(slot);
    },
  };
}

/** What a typed message asks for: a new holdings draft, a step on the open one, or nothing of the kind (null). */
// biome-ignore lint/correctness/noUnusedVariables: used by workbench.js
function chatHoldingsIntent(text, draftOpen, names, existingLabels = []) {
  // Views, saved commands and trades keep their own handling; only a pasted table may contain words such as 买入价.
  if (!hasHoldingsTable(text) && routeWorkbenchPrompt(text).type !== "ask") return null;
  if (draftOpen) return detectChatDraftFollowUp(text, names, existingLabels);
  return detectChatHoldingsUpload(text) ? { kind: "start" } : null;
}
