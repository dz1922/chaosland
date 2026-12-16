import json, glob, os, sys, statistics as st, copy
from collections import defaultdict
from decimal import Decimal as D
from draft import *
GT0 = json.load(open("~/chaosland/.private/screenshots/ground-truth.json"))
GT0["pingan-a.jpg"]["summary"]["today_pl_pct"] = "0.48"  # on screen, missing from hand transcription (checked by eye)
def gt_for(img):
    base = img.split("-s")[0].replace("-crop", "").replace(".jpg", "") + ".jpg"
    g = copy.deepcopy(GT0[base])
    if "-crop" in img: g["positions"] = g["positions"][:-1]
    return g
def cls(img): return "crop" if "crop" in img else ("s40" if "s40" in img else ("s28" if "s28" in img else "clean"))
def key(fl): return (fl["rule"], fl["severity"], fl["path"])
def eq(a, b):
    if a is None or b is None: return a is None and b is None
    return D(a) == D(b)
def score(dr, g):
    gd = from_gt(g, {})
    ok = tot = halluc = 0; misses = []
    for k in ("broker_shown", "account_shown", "currency"):
        tot += 1; good = dr["account"].get(k) == g[k]; ok += good
        if not good: misses.append(f"account.{k}")
    for k, v in g["summary"].items():
        tot += 1; got = dr["summary"].get(k, {}).get("value"); good = eq(got, v); ok += good
        if not good: misses.append(f"summary.{k}")
    for k, c in dr["summary"].items():
        if k not in g["summary"] and c["value"] is not None: halluc += 1; misses.append(f"extra summary.{k}")
    tot += 1; ok += len(dr["positions"]) == len(g["positions"])
    if len(dr["positions"]) != len(g["positions"]): misses.append("row_count")
    for i, gp in enumerate(g["positions"]):
        p = next((x for x in dr["positions"] if x["name_shown"] == gp["name"]), dr["positions"][i] if i < len(dr["positions"]) else None)
        tot += 1; good = p is not None and p["name_shown"] == gp["name"]; ok += good
        if not good: misses.append(f"row{i}.name")
        for k in POS:
            if k not in gp: 
                if p and p["fields"].get(k, {}).get("value") is not None: halluc += 1; misses.append(f"extra row{i}.{k}")
                continue
            tot += 1
            got = p["fields"].get(k, {}).get("value") if p else None
            good = eq(got, gp[k]); ok += good
            if not good:
                if gp[k] is None: halluc += 1
                misses.append(f"row{i}.{k}")
    return ok, tot, halluc, misses
def load(f):
    v, m, img, t = os.path.basename(f)[:-5].split("_")
    r = json.load(open(f))
    if "error" in r or not isinstance(r.get("out"), dict): return v, m, img, r, None
    src = {"kind": "screenshot", "file": img, "variant": v, "model": m}
    try: dr = (from_A if v == "A" else from_B)(r["out"], src)
    except Exception as e: return v, m, img, r, ("parse_error", str(e))
    return v, m, img, r, dr
if __name__ == "__main__":
    imgs = {os.path.basename(f)[:-5].split("_")[2] for f in glob.glob("runs/*.json")}
    expected = {img: {key(x) for x in validate(from_gt(gt_for(img), {}))} for img in imgs}
    if "-x" in sys.argv:
        for img, e in expected.items(): print(img, sorted(e))
    agg = defaultdict(lambda: defaultdict(list)); detail = []
    for f in sorted(glob.glob("runs/*.json")):
        v, m, img, r, dr = load(f)
        a = agg[(cls(img), v, m)]
        if dr is None or isinstance(dr, tuple): a["fail"].append(1); detail.append((f, "FAIL", dr if dr else r.get("error"))); continue
        ok, tot, hal, misses = score(dr, gt_for(img))
        fl = {key(x) for x in validate(copy.deepcopy(dr))}
        exp = expected[img]
        a["acc"].append(ok / tot); a["hal"].append(hal); a["lat"].append(r["latency_s"]); a["cost"].append(r.get("cost") or 0)
        a["flag_tp"].append(len(fl & exp)); a["flag_fp"].append(len(fl - exp)); a["flag_fn"].append(len(exp - fl))
        a["perfect"].append(ok == tot)
        vf = validate(copy.deepcopy(dr)); hard = [x for x in vf if x["severity"] != "info"]
        wrong = [x for x in misses if not x.startswith("extra") and x != "row_count"]
        def caught(w):
            if w.startswith("row"):
                i = w[3:].split(".")[0]; return any(x["path"] == f"/positions/{i}" or x["path"].startswith(f"/positions/{i}/") for x in hard)
            if w.startswith("summary."): return any(x["path"] == "/summary/" + w.split(".")[1] for x in hard)
            if w == "account.account_shown": return any(x["path"] == "/account/account_shown" for x in hard)
            if w == "account.currency": return any(x["path"] == "/account/currency" for x in hard)
            return False
        a["wrong"].append(len(wrong)); a["caught"].append(sum(caught(w) for w in wrong))
        a["any_alarm_when_wrong"].append(bool(hard) if wrong else None)
        badrows = {w[3:].split(".")[0] for w in wrong if w.startswith("row")}
        a["false_alarm"].append(sum(1 for x in hard if (x["rule"], x["severity"], x["path"]) not in exp and not (
            (x["path"].startswith("/positions/") and x["path"].split("/")[2] in badrows) or x["path"].startswith("/summary") and wrong)))
        detail.append((f, f"{ok}/{tot}", misses, sorted(fl - exp), sorted(exp - fl)))
    print("class variant model  n  field_acc(mean,min)  all_right  halluc  expflags TP/FP/FN  lat_s(med,max)  fails | wrong caught(field-level) draft_alarmed_when_wrong false_alarms")
    for (c, v, m), a in sorted(agg.items()):
        n = len(a["acc"])
        if not n: print(c, v, m, "all failed", len(a["fail"])); continue
        print(f"{c:5} {v:2} {m:6} {n:2}  {st.mean(a['acc'])*100:5.1f}% {min(a['acc'])*100:5.1f}%  {sum(a['perfect'])}/{n}  {sum(a['hal'])}  "
              f"{sum(a['flag_tp'])}/{sum(a['flag_fp'])}/{sum(a['flag_fn'])}  {st.median(a['lat']):5.1f} {max(a['lat']):5.1f}  {len(a['fail'])} | {sum(a['wrong'])} {sum(a['caught'])} {sum(1 for x in a['any_alarm_when_wrong'] if x)}/{sum(1 for x in a['any_alarm_when_wrong'] if x is not None)} {sum(a['false_alarm'])}")
    if "-v" in sys.argv:
        for d in detail: print(*d)
