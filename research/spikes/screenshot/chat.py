# throwaway: chat correction -> JSON Patch against an editable view of the draft, then revalidate
import json, copy, sys
from concurrent.futures import ThreadPoolExecutor
from llm import call
from score import gt_for
from draft import from_gt, validate, cell, POS
SCHEMA = {"type": "object", "additionalProperties": False, "required": ["action", "ops", "question", "summary"], "properties": {
  "action": {"type": "string", "enum": ["patch", "clarify", "noop"]},
  "ops": {"type": "array", "items": {"type": "object", "additionalProperties": False, "required": ["op", "path", "value"], "properties": {
     "op": {"type": "string", "enum": ["test", "replace", "add", "remove"]}, "path": {"type": "string"},
     "value": {"type": ["string", "number", "object", "null"]}}}},
  "question": {"type": ["string", "null"]}, "summary": {"type": "string"}}}
PROMPT = """You edit a draft holdings snapshot that the user is reviewing before saving. Reply to the user's message with a minimal RFC 6902 JSON Patch against the VIEW below.
Rules:
- Change only what the user asked. Do not recompute or "fix" other fields; deterministic validation runs after your patch and will report inconsistencies.
- Before every replace/remove under /positions/N, add a test op on /positions/N/name with the row's current name, so a stale index fails safely.
- Numbers as strings exactly as the user gave them. To add a row use path /positions/- with an object holding only the fields the user gave.
- If the message could refer to more than one row or field, action=clarify, ops=[], and ask one short question in the user's language.
- If the draft already matches the message, action=noop.
- summary: one short sentence in the user's language describing the change.
VIEW:
{view}
USER: {msg}"""
def view(d):
    return {"account": {k: d["account"].get(k) for k in ("broker_shown", "account_shown", "currency")},
            "summary": {k: c["value"] for k, c in d["summary"].items()},
            "positions": [{"name": p["name_shown"], **{k: c["value"] for k, c in p["fields"].items() if c["origin"] == "shown"}} for p in d["positions"]]}
def ptr(doc, path):
    parts = [p.replace("~1", "/").replace("~0", "~") for p in path.lstrip("/").split("/")]
    for p in parts[:-1]: doc = doc[int(p)] if isinstance(doc, list) else doc[p]
    return doc, parts[-1]
def apply(v, ops):
    v = copy.deepcopy(v)
    for o in ops:
        parent, k = ptr(v, o["path"])
        if isinstance(parent, list): k = len(parent) if k == "-" else int(k)
        if o["op"] == "test":
            if parent[k] != o["value"]: raise ValueError(f"test failed at {o['path']}")
        elif o["op"] == "remove": del parent[k]
        elif o["op"] == "replace":
            if (isinstance(parent, list) and k >= len(parent)) or (isinstance(parent, dict) and k not in parent): raise ValueError(f"replace missing {o['path']}")
            parent[k] = o["value"]
        elif o["op"] == "add":
            if isinstance(parent, list): parent.insert(k, o["value"])
            else: parent[k] = o["value"]
    return v
def unview(v, before):
    d = copy.deepcopy(before); old = view(before)
    d["account"].update(v["account"])
    d["summary"] = {k: (before["summary"][k] if k in before["summary"] and before["summary"][k]["value"] == val else {**cell(None, str(val)), "origin": "user"}) for k, val in v["summary"].items()}
    oldpos = {json.dumps(p, sort_keys=True): before["positions"][i] for i, p in enumerate(old["positions"])}
    d["positions"] = []
    for p in v["positions"]:
        prev = next((b for b in before["positions"] if b["name_shown"] == p["name"]), None)
        f = {k: (prev["fields"][k] if prev and k in prev["fields"] and prev["fields"][k]["value"] == str(val) else {**cell(None, str(val)), "origin": "user"})
             for k, val in p.items() if k != "name" and val is not None}
        d["positions"].append({"name_shown": p["name"], "fields": f, "instrument": prev["instrument"] if prev else {"status": "unresolved", "candidates": []}})
    return d
CASES = [  # (screenshot, message, expected action, expected non-test (op,path) set)
 ("hk-broker.jpg", "示例股票丁其实是 2000 股", "patch", {("replace", "/positions/2/qty")}),
 ("hk-broker.jpg", "示例基金甲已经卖掉了，删掉这一行", "patch", {("remove", "/positions/1")}),
 ("hk-broker.jpg", "百仕达的成本应该是 3.31", "patch", {("replace", "/positions/0/cost")}),
 ("hk-broker.jpg", "这个账户的券商是测试证券", "patch", {("replace", "/account/broker_shown")}),
 ("pingan-a.jpg", "那个 ETF 的数量不对，应该是 60000", "clarify", set()),
 ("pingan-a.jpg", "加一条：贵州茅台 100 股，成本 1500", "patch", {("add", "/positions/-")}),
 ("pingan-a.jpg", "示例股票己现价是 206.16", "noop", set()),
 ("pingan-a.jpg", "示例ETF壬 改成 59000 股，可用也一样", "patch", {("replace", "/positions/1/qty"), ("replace", "/positions/1/available")}),
]
def run(job):
    (img, msg, exp_action, exp_ops), model, t = job
    d = from_gt(gt_for(img), {}); validate(d); base_flags = {(f["rule"], f["path"]) for f in validate(copy.deepcopy(d))}
    r = call(PROMPT.format(view=json.dumps(view(d), ensure_ascii=False), msg=msg), model=model, schema=SCHEMA)
    o = r["out"]; ops = {(x["op"], x["path"]) for x in o["ops"] if x["op"] != "test"}
    tests = all(any(t["op"] == "test" and t["path"].startswith(x["path"].rsplit("/", 1)[0] if x["path"].count("/") > 2 else x["path"]) for t in o["ops"])
                for x in o["ops"] if x["path"].startswith("/positions/") and x["op"] in ("replace", "remove") )
    try:
        nd = unview(apply(view(d), o["ops"]), d); newf = [f for f in validate(nd) if (f["rule"], f["path"]) not in base_flags]; err = None
    except Exception as e: newf, err = [], str(e)
    return {"model": model, "msg": msg, "action_ok": o["action"] == exp_action, "ops_exact": ops == exp_ops, "has_tests": tests,
            "n_ops": len(o["ops"]), "apply_error": err, "new_flags": [(f["rule"], f["severity"], f["path"]) for f in newf],
            "question": o["question"], "summary": o["summary"], "lat": r["latency_s"], "got": sorted(ops)}
if __name__ == "__main__":
    jobs = [(c, m, t) for c in CASES for m in sys.argv[1].split(",") for t in range(int(sys.argv[2]))]
    with ThreadPoolExecutor(8) as ex: res = list(ex.map(run, jobs))
    json.dump(res, open("chat_out.json", "w"), ensure_ascii=False, indent=1)
    for x in res: print(x["model"], x["msg"][:18], "action", x["action_ok"], "ops", x["ops_exact"], "test", x["has_tests"], x["lat"], x["apply_error"] or "", x["new_flags"], x["got"] if not x["ops_exact"] else "", x["question"] or "")
