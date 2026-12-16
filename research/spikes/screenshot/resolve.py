# throwaway: propose tickers for names-only rows; never auto-confirm
import json, sys, copy, re
from concurrent.futures import ThreadPoolExecutor
from llm import call
from score import gt_for
from draft import from_gt, validate
SCHEMA = {"type": "object", "additionalProperties": False, "required": ["rows"], "properties": {"rows": {"type": "array", "items": {
  "type": "object", "additionalProperties": False, "required": ["row", "name_shown", "candidates"], "properties": {
    "row": {"type": "integer"}, "name_shown": {"type": "string"},
    "candidates": {"type": "array", "items": {"type": "object", "additionalProperties": False,
      "required": ["symbol", "exchange", "official_name", "instrument_type", "confidence", "why"],
      "properties": {"symbol": {"type": "string"}, "exchange": {"type": "string", "enum": ["SSE", "SZSE", "HKEX", "NYSE", "NASDAQ", "other"]},
        "official_name": {"type": "string"}, "instrument_type": {"type": "string", "enum": ["stock", "etf", "fund", "bond", "other"]},
        "confidence": {"type": "number"}, "why": {"type": "string"}}}}}}}}}
PROMPT = """Rows from a broker holdings screenshot. Only display names are shown, no tickers. Account currency {cur}, market {mkt}.
For each row propose up to 3 candidate listings, most likely first. confidence is your probability (0-1) that the candidate is the exact instrument held. The price given is market_value/qty from the screenshot (the screenshot date is unknown); use it only as a weak hint. If a name could match several funds (e.g. several issuers' ETFs on one index), list them and lower confidence. Do not invent symbols you are not sure exist; give fewer candidates instead.
Rows:
{rows}"""
# my own reading, NOT verified against exchange data; ETFs marked None where I am unsure
REF = {"示例港股庚": "1168", "示例基金甲": "3081", "示例股票丁": "9896", "示例券商股": "601688", "示例股票辛": "300291",
       "示例股票己": "300750", "示例股票戊": "300008", "示例股票丙": "300133", "示例ETF壬": None, "示例ETF乙": "159949"}
def code_ok(c):  # deterministic shape checks: exchange vs code pattern
    s = re.sub(r"\D", "", c["symbol"])
    return {"SSE": re.fullmatch(r"(6\d{5}|5\d{5})", s), "SZSE": re.fullmatch(r"([03]\d{5}|1[56]\d{4})", s),
            "HKEX": re.fullmatch(r"\d{1,5}", s)}.get(c["exchange"]) is not None
def run(args):
    img, model, mkt = args
    g = gt_for(img); d = from_gt(g, {}); d["account"]["market"] = mkt; validate(d)
    rows = "\n".join(f'{i}. {p["name_shown"]}  qty={p["fields"]["qty"]["value"]}  price≈{p["fields"]["price"]["value"]}' for i, p in enumerate(d["positions"]))
    r = call(PROMPT.format(cur=g["currency"], mkt=mkt, rows=rows), model=model, schema=SCHEMA)
    out = []
    for row in r["out"]["rows"]:
        cs = sorted(row["candidates"], key=lambda c: -c["confidence"])
        top = cs[0] if cs else None
        ref = REF.get(row["name_shown"], "missing")
        out.append({"name": row["name_shown"], "n_cand": len(cs), "top": top and re.sub(r"\D", "", top["symbol"]).lstrip("0") ,
                    "conf": top and top["confidence"], "shape_ok": top and code_ok(top),
                    "agrees_with_my_ref": None if ref is None else (top is not None and re.sub(r"\D", "", top["symbol"]).lstrip("0") == ref.lstrip("0")),
                    "status": "proposed", "needs_user_confirmation": True})
    return img, model, r["latency_s"], out
if __name__ == "__main__":
    jobs = [(i, m, k) for i, k in (("hk-broker.jpg", "HK"), ("pingan-a.jpg", "CN_A")) for m in ("haiku", "sonnet", "opus")]
    with ThreadPoolExecutor(6) as ex: res = list(ex.map(lambda j: run((j[0], j[1], j[2])), jobs))
    json.dump(res, open("resolve_out.json", "w"), ensure_ascii=False, indent=1)
    for img, m, lat, out in res:
        agree = [o["agrees_with_my_ref"] for o in out if o["agrees_with_my_ref"] is not None]
        print(img, m, f"lat={lat}s", f"top1 agrees with my reading {sum(agree)}/{len(agree)}",
              "confs", [o["conf"] for o in out], "shape_ok", [bool(o["shape_ok"]) for o in out], "ncand", [o["n_cand"] for o in out])
