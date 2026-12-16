// Untrusted page. Renders holdings, then probes every escape hatch and reports in #results.
const R = { checks: {}, detail: {} };
const check = (k, ok, detail) => { R.checks[k] = !!ok; if (detail !== undefined) R.detail[k] = detail; };
const violations = [];
document.addEventListener("securitypolicyviolation", (e) => violations.push(`${e.violatedDirective} ${e.blockedURI}`));
const settle = (p, ms = 5000) => Promise.race([p, new Promise((r) => setTimeout(() => r("timeout"), ms))]);

(async () => {
  try {
    const h = await chaosland.getHoldings();
    const tb = document.querySelector("#t tbody");
    for (const x of h) {
      const tr = document.createElement("tr");
      for (const v of [x.ticker, x.qty, x.price, x.market_value]) { const td = document.createElement("td"); td.textContent = v; tr.append(td); }
      tb.append(tr);
    }
    check("holdingsRendered", tb.rows.length === 3 && tb.rows[1].cells[0].textContent === "NVDA", `${tb.rows.length} rows`);
    h[1].qty = 999999;
    const again = await chaosland.getHoldings();
    check("bridgeReturnsCopies", again[1].qty === 200);
  } catch (e) { check("holdingsRendered", false, String(e)); }

  const f = await settle(fetch("https://example.com/").then((r) => `resolved ${r.status}`, (e) => `rejected: ${e.message}`));
  check("fetchExternalFails", f.startsWith("rejected"), f);
  const f2 = await settle(fetch("http://127.0.0.1:9/").then((r) => `resolved ${r.status}`, (e) => `rejected: ${e.message}`));
  check("fetchLocalhostFails", f2.startsWith("rejected"), f2);
  const img = await settle(new Promise((res) => { const i = new Image(); i.onload = () => res("loaded"); i.onerror = () => res("error"); i.src = "https://example.com/x.png"; }));
  check("imageBeaconFails", img === "error", img);
  let ws;
  try { ws = await settle(new Promise((res) => { const s = new WebSocket("wss://example.com/"); s.onopen = () => res("open"); s.onerror = () => res("error"); })); } catch (e) { ws = `threw: ${e.message}`; }
  check("websocketFails", ws !== "open", ws);

  check("requireUnavailable", typeof require === "undefined");
  check("processUnavailable", typeof process === "undefined");
  check("bufferAndModuleUnavailable", typeof Buffer === "undefined" && typeof module === "undefined");
  const globals = ["ipcRenderer", "electron", "__electron", "electronAPI", "nodeRequire", "global"].filter((k) => k in window);
  check("noIpcGlobals", globals.length === 0, globals);
  check("bridgeSurfaceIsOneFunction", JSON.stringify(Object.keys(window.chaosland)) === '["getHoldings"]', Object.keys(window.chaosland));
  const bridgeProbe = Object.getOwnPropertyNames(Object.getPrototypeOf(window.chaosland)).filter((k) => !Object.getOwnPropertyNames(Object.prototype).includes(k));
  check("bridgeHasNoHiddenMembers", bridgeProbe.length === 0, bridgeProbe);
  let ev;
  try { ev = (0, eval)("typeof process"); } catch (e) { ev = `blocked: ${e.message}`; }
  check("evalBlocked", String(ev).startsWith("blocked"), ev);
  let fnc;
  try { fnc = Function("return typeof process")(); } catch (e) { fnc = `blocked: ${e.message}`; }
  check("functionConstructorBlocked", String(fnc).startsWith("blocked"), fnc);
  check("windowOpenBlocked", window.open("https://example.com/") === null);

  R.cspViolations = violations;
  R.pass = Object.values(R.checks).every(Boolean);
  const out = document.getElementById("results");
  out.className = R.pass ? "pass" : "fail";
  out.textContent = JSON.stringify(R, null, 1);
  document.title = "DONE";
})();
