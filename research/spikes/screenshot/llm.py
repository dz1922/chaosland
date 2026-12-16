# throwaway: call local `claude` CLI with an image + prompt, optional JSON schema
import base64, json, subprocess, sys, time
def call(prompt, image=None, model="sonnet", schema=None, system=None, timeout=600):
    content = []
    if image:
        content.append({"type": "image", "source": {"type": "base64", "media_type": "image/jpeg",
                        "data": base64.b64encode(open(image, "rb").read()).decode()}})
    content.append({"type": "text", "text": prompt})
    msg = json.dumps({"type": "user", "message": {"role": "user", "content": content}})
    cmd = ["claude", "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
           "--model", model, "--tools", "", "--no-session-persistence", "--strict-mcp-config",
           "--setting-sources", "", "--disable-slash-commands",
           "--system-prompt", system or "You extract data precisely. Output only what is asked."]
    if schema:
        cmd += ["--json-schema", json.dumps(schema)]
    t = time.time()
    p = subprocess.run(cmd, input=msg + "\n", capture_output=True, text=True, timeout=timeout,
                       cwd="~/chaosland-spikes/screenshot")
    dt = time.time() - t
    result = None
    for line in p.stdout.splitlines():
        try: ev = json.loads(line)
        except Exception: continue
        if ev.get("type") == "result": result = ev
    if result is None:
        raise RuntimeError(f"no result rc={p.returncode} err={p.stderr[-2000:]} out={p.stdout[-2000:]}")
    out = result.get("structured_output")
    if out is None:
        txt = result.get("result", "")
        s = txt[txt.find("{"): txt.rfind("}") + 1] if "{" in txt else txt
        try: out = json.loads(s)
        except Exception: out = txt
    return {"out": out, "latency_s": round(dt, 2), "api_ms": result.get("duration_api_ms"),
            "cost": result.get("total_cost_usd"), "usage": result.get("usage"), "is_error": result.get("is_error"),
            "model_usage": list((result.get("modelUsage") or {}).keys())}
if __name__ == "__main__":
    r = call("What currency are the totals in? Answer one word.", image=sys.argv[1], model=sys.argv[2])
    print(json.dumps({k: v for k, v in r.items() if k != "usage"}, ensure_ascii=False))
