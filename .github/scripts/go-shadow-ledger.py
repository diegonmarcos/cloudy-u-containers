#!/usr/bin/env python3
"""
go-shadow-ledger — the daily record behind the "7 clean days of recorded parity" rule for the Go shadows (#1875, #1880, #1882).

  go-shadow-ledger.py update LEDGER RESULTS_DIR DATE RUN_ID   fold one day's results into the ledger
  go-shadow-ledger.py check  LEDGER                           validate the ledger, print every shadow's clock

RESULTS_DIR holds one <shadow>.json per tester run: {"shadow": "<service dir>", "result": "pass" | "fail"}. A day is CLEAN when every
tester of the shadow passed on that day's run. The clock of a shadow is its current streak of consecutive clean calendar days; a
failed day or a day without a record breaks it. `eligible_on` is the first date the streak reaches the window (streak start +
window_days); `eligible` is true only once the streak itself has that many recorded clean days. This is the CI parity record
(the Node/Python reference against the Go port, same requests, same fakes); it does not replace a live mirror where a service
declares one. Services with `cutover: never` keep their record but are never switched over.
"""
import datetime as dt
import json
import sys


def streak(days):
    """(clean_since, length) of the unbroken run of clean days ending at the latest recorded day, else (None, 0)."""
    if not days:
        return None, 0
    last = max(days)
    d = dt.date.fromisoformat(last)
    if days[last]["result"] != "pass":
        return None, 0
    n = 0
    since = d
    while days.get(d.isoformat(), {}).get("result") == "pass":
        since = d
        n += 1
        d -= dt.timedelta(days=1)
    return since.isoformat(), n


def refresh(shadow, window):
    since, n = streak(shadow["days"])
    shadow["clean_since"] = since
    shadow["clean_days"] = n
    shadow["eligible"] = n >= window and shadow.get("cutover") != "never"
    shadow["eligible_on"] = (dt.date.fromisoformat(since) + dt.timedelta(days=window)).isoformat() if since else None


def update(path, results, date, run):
    led = json.load(open(path))
    window = led["window_days"]
    import os
    for f in sorted(os.listdir(results)):
        if not f.endswith(".json"):
            continue
        r = json.load(open(os.path.join(results, f)))
        sh = led["shadows"].get(r["shadow"])
        if sh is None:
            print("not in the ledger:", r["shadow"])
            continue
        sh["days"][date] = {"result": r["result"], "run": run}
        refresh(sh, window)
    json.dump(led, open(path, "w"), indent=1, ensure_ascii=False)
    open(path, "a").write("\n")


def check(path):
    led = json.load(open(path))
    window = led["window_days"]
    bad = 0
    for name, sh in led["shadows"].items():
        for k in ("ticket", "shadow_since", "cutover", "days"):
            if k not in sh:
                print("FAIL", name, "missing", k)
                bad += 1
        before = (sh.get("clean_since"), sh.get("clean_days"), sh.get("eligible_on"))
        refresh(sh, window)
        if before != (sh["clean_since"], sh["clean_days"], sh["eligible_on"]):
            print("FAIL", name, "clock out of date", before, "->", (sh["clean_since"], sh["clean_days"], sh["eligible_on"]))
            bad += 1
        print("%-48s %-6s since %s | clean %s day(s) since %s | 7 days end %s | cutover %s" % (
            name, sh["ticket"], sh["shadow_since"], sh["clean_days"], sh["clean_since"], sh["eligible_on"], sh["cutover"]))
    return bad


if __name__ == "__main__":
    if len(sys.argv) == 6 and sys.argv[1] == "update":
        update(*sys.argv[2:])
    elif len(sys.argv) == 3 and sys.argv[1] == "check":
        sys.exit(1 if check(sys.argv[2]) else 0)
    else:
        print(__doc__)
        sys.exit(2)
