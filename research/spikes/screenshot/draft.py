# throwaway: normalize model output -> draft snapshot; deterministic validation
from decimal import Decimal as D, InvalidOperation
import re
SUM = ["total_assets", "market_value", "unrealized_pl", "today_pl", "today_pl_pct", "buying_power", "available_cash", "withdrawable_cash"]
POS = ["market_value", "qty", "available", "cost", "price", "pl", "pl_pct", "weight_pct"]

def parse_raw(s):
    """raw display string -> (Decimal|None, decimals shown). '-' / '--' / '' -> None."""
    if s is None: return None, 0
    t = str(s).strip().replace(",", "").replace("，", "").replace("%", "").replace("−", "-").replace("＋", "+").replace(" ", "")
    if t in ("", "-", "--", "—", "N/A"): return None, 0
    if not re.fullmatch(r"[+-]?\d+(\.\d+)?", t): raise ValueError(f"unparseable {s!r}")
    return D(t), (len(t.split(".")[1]) if "." in t else 0)

def cell(v, raw=None, origin="shown", legible=True):
    if raw is None and v is not None: raw = repr(v) if isinstance(v, float) else str(v)
    try: val, dp = parse_raw(raw)
    except ValueError: legible = False
    if not legible or (raw and "?" in raw): return {"value": None, "raw": raw, "dp": 0, "origin": "shown", "unreadable": True}
    return {"value": None if val is None else str(val), "raw": raw, "dp": dp, "origin": origin}

CUR = [("港币", "HKD"), ("港元", "HKD"), ("HKD", "HKD"), ("人民币", "CNY"), ("CNY", "CNY"), ("RMB", "CNY"), ("美元", "USD"), ("USD", "USD")]
MKT = [("A股", "CN_A"), ("沪深", "CN_A"), ("港股", "HK"), ("美股", "US")]
def first(text, table):
    for k, v in table:
        if text and k in text: return v
    return "unknown"

def from_A(o, src):
    a = o["account"]
    return {"source": src, "account": {"broker_shown": a["broker_name"], "account_shown": a["account_masked"],
                                       "currency": a["currency"], "market": a["market"]},
            "summary": {k: cell(o["summary"].get(k)) for k in SUM if o["summary"].get(k) is not None},
            "positions": [{"name_shown": p["name"], "fields": {k: cell(p.get(k)) for k in POS if p.get(k) is not None},
                           "instrument": {"status": "unresolved", "candidates": []}} for p in o["positions"]]}

def from_B(o, src):
    a = o["account"]
    txt = " ".join(x for x in a.values() if isinstance(x, str)) + " " + " ".join(s["label_shown"] for s in o["summary"])
    summ, errs = {}, []
    for s in o["summary"]:
        if s["field"] != "other" and s["field"] not in summ: summ[s["field"]] = cell(None, s["raw"], legible=s.get("legible", True))
    pos = []
    for p in o["positions"]:
        f = {}
        for v in p["values"]:
            if v["field"] == "other" or v["field"] in f: continue
            c = cell(None, v["raw"], legible=v.get("legible", True))
            if c["value"] is not None or c.get("unreadable"): f[v["field"]] = c
        pos.append({"name_shown": p["name_raw"], "name_unreadable": not p.get("name_legible", True) or "?" in p["name_raw"], "fields": f, "instrument": {"status": "unresolved", "candidates": []}})
    return {"source": src, "account": {"broker_shown": a["broker_text"], "account_shown": a["account_text"],
            "account_unreadable": a.get("account_text_legible") is False,
            "currency": first(txt, CUR), "market": first(txt, MKT)}, "summary": summ, "positions": pos}

def from_gt(g, src):
    return {"source": src, "account": {"broker_shown": g["broker_shown"], "account_shown": g["account_shown"], "currency": g["currency"]},
            "summary": {k: cell(None, v) for k, v in g["summary"].items() if v is not None},
            "positions": [{"name_shown": p["name"], "fields": {k: cell(None, p[k]) for k in POS if p.get(k) is not None},
                           "instrument": {"status": "unresolved", "candidates": []}} for p in g["positions"]]}

# ---------------- validation ----------------
def V(f, k): return D(f[k]["value"]) if k in f and f[k]["value"] is not None else None
def half(dp): return D(5) / (D(10) ** (dp + 1))
CENT = D("0.01")

def validate(d):
    flags = []
    def flag(rule, sev, path, msg): flags.append({"rule": rule, "severity": sev, "path": path, "msg": msg})
    S = d["summary"]
    if d["account"].get("currency") in (None, "unknown"): flag("currency_known", "error", "/account/currency", "currency not identified")
    names = [p["name_shown"] for p in d["positions"]]
    if d["account"].get("account_unreadable"): flag("unreadable", "warning", "/account/account_shown", "masked account not fully legible")
    for k, c in S.items():
        if c.get("unreadable"): flag("unreadable", "error", f"/summary/{k}", f"unreadable {c['raw']!r}")
    for i, p in enumerate(d["positions"]):
        if p.get("name_unreadable"): flag("unreadable", "error", f"/positions/{i}/name_shown", "name not legible")
        for k, c in p["fields"].items():
            if c.get("unreadable"): flag("unreadable", "error", f"/positions/{i}/fields/{k}", f"unreadable {c['raw']!r}")
    for i, p in enumerate(d["positions"]):
        f, path = p["fields"], f"/positions/{i}"
        qty, avail, mv, price, cost = V(f, "qty"), V(f, "available"), V(f, "market_value"), V(f, "price"), V(f, "cost")
        if names.count(p["name_shown"]) > 1: flag("duplicate_name", "warning", path, f"name appears twice")
        if qty is None or (mv is None and price is None): flag("row_required", "error", path, "needs qty and market_value or price"); continue
        if qty <= 0: flag("qty_positive", "error", path + "/fields/qty", "qty <= 0")
        if qty != qty.to_integral_value(): flag("qty_integer", "warning", path + "/fields/qty", "fractional qty")
        if avail is not None and avail > qty: flag("available_le_qty", "error", path + "/fields/available", f"available {avail} > qty {qty}")
        if price is None and mv is not None:
            price = (mv / qty).quantize(D("0.0001"))
            f["price"] = {"value": str(price), "raw": None, "dp": 4, "origin": "derived"}
            flag("price_derived", "info", path + "/fields/price", f"price not shown; derived market_value/qty = {price}")
        elif mv is not None and f["price"]["origin"] == "shown":
            tol = qty * half(f["price"]["dp"]) + CENT
            if abs(qty * price - mv) > tol: flag("row_value", "error", path, f"qty*price {qty*price} vs market_value {mv} (tol {tol})")
        pl = V(f, "pl")
        if cost is not None and mv is not None:
            exp = mv - cost * qty
            tol = qty * half(f["cost"]["dp"]) + CENT
            if pl is not None and abs(pl - exp) > tol + abs(mv) * D("0.003"):  # 0.3% slack for fees in broker pl
                flag("row_pl", "warning", path + "/fields/pl", f"pl {pl} vs mv-cost*qty {exp}")
            if pl is None: f["pl"] = {"value": str(exp), "raw": None, "dp": 2, "origin": "derived"}
        plp = V(f, "pl_pct")
        if plp is not None and pl is not None and cost:
            exp = pl / (cost * qty) * 100
            if abs(plp - exp) > D("0.05") + abs(exp) * half(f["cost"]["dp"]) / cost: flag("row_pl_pct", "warning", path + "/fields/pl_pct", f"pl_pct {plp} vs {exp:.3f}")
    rows = [p["fields"] for p in d["positions"]]
    mvs = [V(f, "market_value") or (V(f, "qty") * V(f, "price") if V(f, "qty") is not None and V(f, "price") is not None else None) for f in rows]
    smv, ta = V(S, "market_value"), V(S, "total_assets")
    if smv is not None:
        known = [m for m in mvs if m is not None]
        diff = sum(known) - smv
        if abs(diff) > CENT * len(mvs) or len(known) < len(mvs):
            rel = abs(diff) / smv
            flag("sum_market_value", "warning" if rel <= D("0.005") else "error", "/summary/market_value",
                 f"sum of {len(known)}/{len(mvs)} readable rows {sum(known)} vs shown {smv}: diff {diff} ({rel*100:.3f}%)")
    upl = V(S, "unrealized_pl")
    pls = [V(f, "pl") for f in rows]
    if upl is not None and None not in pls:
        tol = sum(V(f, "qty") * half(f["cost"]["dp"]) for f in rows if "cost" in f and V(f, "qty") is not None) + CENT * len(rows)
        diff = sum(pls) - upl
        if abs(diff) > tol: flag("sum_unrealized_pl", "warning", "/summary/unrealized_pl", f"sum of rows {sum(pls)} vs shown {upl}: diff {diff}")
    cash = V(S, "available_cash")
    if ta is not None and smv is not None and cash is not None and abs(smv + cash - ta) > CENT:
        flag("assets_identity", "warning", "/summary/total_assets", f"market_value + cash {smv+cash} vs total_assets {ta}")
    ws = [V(f, "weight_pct") for f in rows]
    if any(w is not None for w in ws) and ta:
        for i, (w, m) in enumerate(zip(ws, mvs)):
            if w is None or m is None: continue
            if min(abs(w - m / den * 100) for den in (ta, smv or ta)) > D("0.06"):
                flag("row_weight", "warning", f"/positions/{i}/fields/weight_pct", f"weight {w} vs mv/total {m/ta*100:.2f}")
        tw = sum(w for w in ws if w is not None)
        if abs(tw - 100) > D("0.1"):
            cash_pct = (ta - smv) / ta * 100 if smv is not None else None
            ok = cash_pct is not None and abs(tw + cash_pct - 100) <= D("0.1") * len(ws)
            flag("weight_sum", "info" if ok else "warning", "/positions",
                 f"weights sum {tw}; non-position share of total_assets {cash_pct:.2f}" if cash_pct is not None else f"weights sum {tw}")
    return flags
