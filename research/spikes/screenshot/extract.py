import json, sys, os, itertools, re
from concurrent.futures import ThreadPoolExecutor
from llm import call
from schemas import *
IMG = {"hk-broker.jpg": "~/chaosland/.private/screenshots/hk-broker.jpg",
       "pingan-a.jpg": "~/chaosland/.private/screenshots/pingan-a.jpg"}
import glob as _g
for _p in _g.glob("~/chaosland-spikes/screenshot/img/*.jpg"): IMG[_p.rsplit("/",1)[1]] = _p
if os.environ.get("ONLY"): IMG = {k: v for k, v in IMG.items() if re.search(os.environ["ONLY"], k)}
V = {"A": (A_PROMPT, A_SCHEMA), "B": (B_PROMPT, B_SCHEMA), "B2": (B2_PROMPT, B2_SCHEMA)}
os.makedirs("runs", exist_ok=True)
variants, models, trials = sys.argv[1].split(","), sys.argv[2].split(","), int(sys.argv[3])
jobs = [j for j in itertools.product(variants, models, IMG, range(trials))
        if not os.path.exists(f"runs/{j[0]}_{j[1]}_{j[2]}_{j[3]}.json")]
def run(j):
    v, m, img, t = j
    try:
        r = call(V[v][0], image=IMG[img], model=m, schema=V[v][1])
    except Exception as e:
        r = {"error": str(e)[:500]}
    json.dump(r, open(f"runs/{v}_{m}_{img}_{t}.json", "w"), ensure_ascii=False, indent=1)
    return j, r.get("latency_s"), r.get("error")
with ThreadPoolExecutor(int(os.environ.get("PAR", 6))) as ex:
    for res in ex.map(run, jobs): print(res, flush=True)
