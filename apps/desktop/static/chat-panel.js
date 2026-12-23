// The AI panel as a column of the window: how wide it is, and the mark on 「展开 AI」 when a reply came while it was folded.
(() => {
  const KEY = "chaosland.ai-panel-width";
  const shell = el("workbench");
  const panel = el("ai-panel");
  const handle = el("ai-resizer");
  const unread = el("chat-unread");

  const free = () => shell.clientWidth - document.querySelector(".workbench-sidebar").offsetWidth;
  const read = () => {
    try {
      return rememberedPanelWidth(localStorage.getItem(KEY));
    } catch {
      return CHAT_PANEL_WIDTH.initial;
    }
  };
  /** The width the user chose. A smaller window narrows the panel for the moment but never changes this. */
  let wanted = read();
  let shown = 0;

  function show(width) {
    shown = clampPanelWidth(width, free());
    shell.style.setProperty("--ai-width", `${shown}px`);
    handle.setAttribute("aria-valuenow", String(shown));
    handle.setAttribute("aria-valuemin", String(CHAT_PANEL_WIDTH.min));
    handle.setAttribute("aria-valuemax", String(maxPanelWidth(free())));
  }

  function choose(width) {
    show(width);
    wanted = shown;
    try {
      if (wanted === CHAT_PANEL_WIDTH.initial) localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, String(wanted));
    } catch {
      // The width then simply is not remembered.
    }
  }

  handle.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    handle.focus();
    handle.setPointerCapture(event.pointerId);
    const startX = event.clientX;
    const startWidth = shown;
    let moved = false;
    shell.classList.add("is-resizing");
    const move = (e) => {
      if (e.clientX !== startX) moved = true;
      if (moved) show(startWidth + startX - e.clientX);
    };
    const end = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", end);
      handle.removeEventListener("pointercancel", end);
      shell.classList.remove("is-resizing");
      if (moved) choose(shown);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  });
  handle.addEventListener("dblclick", () => choose(CHAT_PANEL_WIDTH.initial));
  handle.addEventListener("keydown", (event) => {
    const width = panelWidthAfterKey(event, shown, free());
    if (width === null) return;
    event.preventDefault();
    choose(width);
  });
  window.addEventListener("resize", () => show(wanted));

  document.addEventListener("chaosland:chat-reply", () => {
    if (panel.hidden) unread.hidden = false;
  });
  document.addEventListener("chaosland:ai-collapsed", (event) => {
    if (event.detail.collapsed) return;
    unread.hidden = true;
    show(wanted);
  });
  document.addEventListener("chaosland:mode-switching", () => {
    unread.hidden = true;
  });

  show(wanted);
})();
