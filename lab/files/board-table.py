"""python3 board-table.py SESSIONS.jsonl...: median and p95 of each scoreboard case and target, all sessions together."""
import json, sys

def at(samples, share):
    return sorted(samples)[min(len(samples) - 1, int(share * len(samples)))]

for path in sys.argv[1:]:
    rows, versions, loads = {}, set(), []
    for line in open(path):
        session = json.loads(line)
        if session.get("phase") != "timing":
            continue
        versions.add(session["version"])
        for name, case in session["report"]["cases"].items():
            entry = rows.setdefault((name, session["target"]), {"samples": [], "bad": 0})
            entry["samples"] += case.get("samplesMs") or []
            entry["bad"] += case["status"] != "ok"
    print(path.split("/")[-2], ", ".join(sorted(versions)))
    for (name, target), entry in sorted(rows.items()):
        samples = entry["samples"]
        if samples:
            print(f"  {name:8} {target:14} p50 {at(samples, .5):8.1f}  p95 {at(samples, .95):8.1f}  n {len(samples)}  not ok {entry['bad']}")
