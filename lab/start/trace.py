"""Which thread works on what between the marks of a visit, from a Chromium trace with CPU profiles.
Usage: python3 -I trace.py TRACE.json [FROM_MARK TO_MARK] [TOP]"""
import collections, json, sys

path = sys.argv[1]
span = sys.argv[2:4] if len(sys.argv) > 3 else []
top = int(sys.argv[4]) if len(sys.argv) > 4 else 12
events = json.load(open(path))
events = events["traceEvents"] if isinstance(events, dict) else events
marks = {}
for e in events:
    if e.get("cat", "").find("user_timing") >= 0 and e["name"].startswith("wos:"): marks.setdefault(e["name"][4:], (e["ts"], e["pid"]))
start = min((e["ts"] for e in events if e["name"] == "navigationStart" and e["ts"] <= marks["script"][0]), default=marks["script"][0], key=lambda t: marks["script"][0] - t)
page = marks["script"][1]
names = {(e["pid"], e["tid"]): e["args"]["name"] for e in events if e.get("ph") == "M" and e["name"] == "thread_name"}
print("  ".join(f"{name} {(ts - start) / 1000:.0f}" for name, (ts, _) in sorted(marks.items(), key=lambda m: m[1][0])))
at = lambda name: float(name) * 1000 + start if name.replace(".", "").isdigit() else marks[name][0]
a, b = (at(span[0]), at(span[1])) if span else (start, max(ts for ts, _ in marks.values()))
print(f"from {(a - start) / 1000:.0f} to {(b - start) / 1000:.0f} ms")
busy = collections.defaultdict(float)
long = collections.defaultdict(list)
for e in events:
    if e.get("ph") != "X" or e["pid"] != page or "dur" not in e: continue
    begin, end = max(a, e["ts"]), min(b, e["ts"] + e["dur"])
    if end <= begin: continue
    key = (e["pid"], e["tid"])
    if e["name"] in ("ThreadControllerImpl::RunTask", "RunTask"): busy[key] += (end - begin) / 1000
    elif end - begin > 3000: long[key].append((round((begin - start) / 1000), round((end - begin) / 1000), e["name"]))
# Self time of functions, from the profiles of each thread.
nodes, own, last = {}, collections.defaultdict(lambda: collections.defaultdict(float)), {}
owner = {}
for e in events:
    if e["name"] == "Profile": last[(e["pid"], e["id"])] = e["args"]["data"]["startTime"]; owner[(e["pid"], e["id"])] = e["tid"]
for e in sorted((e for e in events if e["name"] == "ProfileChunk"), key=lambda e: e["ts"]):
    key, data = (e["pid"], e["id"]), e["args"]["data"]
    if key not in last: continue
    known = nodes.setdefault(key, {})
    for node in data.get("cpuProfile", {}).get("nodes", []): known[node["id"]] = node["callFrame"]
    for sample, delta in zip(data.get("cpuProfile", {}).get("samples", []), data.get("timeDeltas", [])):
        now = last[key] = last[key] + delta
        if e["pid"] != page or not a <= now <= b or delta < 0: continue
        frame = known.get(sample, {})
        name = frame.get("functionName") or "(anonymous)"
        if name in ("(idle)", "(root)"): continue
        where = frame.get("url", "").split("/")[-1][:28]
        own[(e["pid"], owner[key])][f"{name[:44]} {where}:{frame.get('lineNumber', '')}"] += delta / 1000
for key in sorted(set(busy) | set(own), key=lambda k: -max(busy[k], sum(own[k].values()))):
    total = sum(own[key].values())
    if max(busy[key], total) < 3: continue
    print(f"\n{names.get(key, key)} {key[1]}: tasks {busy[key]:.0f} ms, in functions {total:.0f} ms")
    for name, ms in sorted(own[key].items(), key=lambda f: -f[1])[:top]:
        if ms >= 1: print(f"  {ms:6.1f}  {name}")
    for begin, ms, name in sorted(long[key])[:8]: print(f"     at {begin} for {ms}: {name}")
