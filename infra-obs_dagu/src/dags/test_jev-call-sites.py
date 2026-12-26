#!/usr/bin/env python3
"""#882/#883 guard: "Jev has no opinion" == today's behaviour, per Dagu call site.
Runs the real step commands of the four DAGs that ask Jev (health_mail-ingest S2, health_docker-containers S5,
ops_deploy-pull-up S8, security_auth-events S10) under stub ssh/curl/date, and compares every ntfy publish
with jev-call-sites.golden.json (captured from the DAGs BEFORE Jev was wired). Cases: Jev disabled, sidecar
unreachable, no_key, gate_closed, malformed answer -> payloads identical to golden; an opinion -> only the
advice differs (and only where the DAG says so). Also: jev-ask.sh always exits 0.
Regenerate the golden only from a DAG revision without Jev:  python3 test_jev-call-sites.py --capture
Run: python3 src/dags/test_jev-call-sites.py   (needs yaml, jq, sh)"""
import json, os, shutil, stat, subprocess, sys, tempfile, yaml

HERE = os.path.dirname(os.path.abspath(__file__))
GOLD = os.path.join(HERE, "jev-call-sites.golden.json")
CASES = {  # dag -> (stub ssh output, ssh exit code)
    "health_mail-ingest": ("30", 0),
    "health_docker-containers": ("", 0),
    "ops_deploy-pull-up": ("", 1),
    "security_auth-events": ("1", 0),
    "ops_backup-check": ("0", 0),
    "ops_capacity-review": ("", 0),
}
FAKE_CONSOLIDATED = {
    "vms": {"v1": {"ssh_alias": "oci-x", "wg_ip": "10.0.0.9", "user": "ubuntu"}},
    "services": {"s": {"vm": "v1", "backup": {"enabled": True}, "containers": {"c": {"db_engine": "postgres"}}}},
}
LATEST = json.dumps({"containers": [{"name": "caddy", "health": "unhealthy", "status": "x"}]})


def stubs(d, answer):
    open(os.path.join(d, "curl"), "w").write("""#!/bin/sh
# records every ntfy publish; answers latest.json and the sidecar from env
url=""; data=""; hdr=""
while [ $# -gt 0 ]; do case "$1" in
  -H) hdr="$hdr|$2"; shift 2;; -d) data="$2"; shift 2;;
  -X|--max-time|-m) shift 2;; -s|-sf|-S) shift;; http*) url="$1"; shift;; *) shift;; esac; done
[ "$data" = "@-" ] && data=$(cat)
case "$url" in
  *:8199/*) printf '%s' "$STUB_LATEST";;
  *:4198/status) ;;  # #2460 the waker's idle list is a read, not a publish
  *:3110/decide/*) [ -n "$STUB_ANSWER" ] && printf '%s' "$STUB_ANSWER"; [ "$STUB_ANSWER" = DOWN ] && exit 7;;
  *:3110/outcome/*) printf '%s\\n' "$url|$data" >> "$STUB_OUTCOMES";;
  *infra_jev*) ;;
  *) printf '%s\\n' "$url$hdr|$data" >> "$STUB_LOG";;
esac
exit 0
""")
    open(os.path.join(d, "ssh"), "w").write('#!/bin/sh\nprintf "%s" "$STUB_SSH"\nexit $STUB_SSH_RC\n')
    open(os.path.join(d, "date"), "w").write('#!/bin/sh\ncase "$*" in *%A*) echo Tuesday;; *%H*) echo 03;; *%b*%e*) echo "Oct 20";; *) /bin/date "$@";; esac\n')
    for n in ("curl", "ssh", "date"):
        os.chmod(os.path.join(d, n), 0o755)


def run_dag(name, answer):
    doc = yaml.safe_load(open(os.path.join(HERE, name + ".yaml")))
    env = {k: str(v) for e in doc.get("env", []) for k, v in e.items()}
    data_root = "/var/lib/dagu/data"
    env["JEV_ASK"] = os.path.join(HERE, "lib", "jev-ask.sh")
    # #2115/#2116: the DAGs source the shared alert-state and auth-journal libs (state under the data root)
    env["ALERT_LIB"] = os.path.join(HERE, "lib", "alert-state.sh")
    env["AUTH_LIB"] = os.path.join(HERE, "lib", "auth-journal.sh")
    env["ALERT_STATE_DIR"] = data_root + "/alert-state"
    out = []
    for step in doc["steps"]:
        with tempfile.TemporaryDirectory() as d:
            stubs(d, answer)
            log = os.path.join(d, "log")
            os.makedirs(os.path.join(d, "data", "cloud-data"), exist_ok=True)
            json.dump(FAKE_CONSOLIDATED, open(os.path.join(d, "data", "cloud-data", "_cloud-data-consolidated.json"), "w"))
            e = dict(os.environ, PATH=d + os.pathsep + os.environ["PATH"], TMPDIR=d, STUB_LOG=log, STUB_OUTCOMES=os.path.join(d, "outcomes"), JEV_STATE_DIR=os.path.join(d, "state"), STUB_LATEST=LATEST,
                     STUB_SSH=CASES[name][0], STUB_SSH_RC=str(CASES[name][1]), STUB_ANSWER=answer or "", **env)
            if answer is None:
                e["JEV_ASK_DISABLE"] = "1"
            e = {k: v.replace(data_root, os.path.join(d, "data")) if isinstance(v, str) else v for k, v in e.items()}
            cmd = step["command"].replace(data_root, os.path.join(d, "data"))
            subprocess.run(["sh", "-c", cmd], env=e, capture_output=True, timeout=60)
            out.append(open(log).read().splitlines() if os.path.exists(log) else [])
    return out


ANSWERS = {  # no opinion in every way the sidecar or the network can fail
    "jev disabled": None,
    "sidecar unreachable": "DOWN",
    "no_key": json.dumps({"ok": False, "use": "x", "reason": "no_key"}),
    "gate_closed": json.dumps({"ok": False, "use": "x", "reason": "gate_closed"}),
    "malformed": "<html>502</html>",
}


def outcome_test(fails):
    """The automatic outcome: an answer's call id is remembered, and when the situation resolves the observed
    result is posted to /outcome (never when nothing was asked, never twice)."""
    with tempfile.TemporaryDirectory() as d:
        stubs(d, None)
        out = os.path.join(d, "outcomes")
        e = dict(os.environ, PATH=d + os.pathsep + os.environ["PATH"], TMPDIR=d, STUB_LOG=os.path.join(d, "log"), STUB_OUTCOMES=out,
                 JEV_STATE_DIR=os.path.join(d, "state"), STUB_SSH="", STUB_SSH_RC="0", STUB_LATEST="",
                 STUB_ANSWER=json.dumps({"ok": False, "reason": "gate_closed", "call": "abc123"}))
        ask = os.path.join(HERE, "lib", "jev-ask.sh")
        run = lambda *a, **kw: subprocess.run(["sh", ask, *a], env=dict(e, **kw), capture_output=True, text=True)
        run("settle-age", "mail_ingest_stall", "stall", "7200", "abnormal", "true", "false")
        if os.path.exists(out):
            fails.append("outcome: posted although nothing was asked")
        r = run("mail_ingest_stall", "age_hours=30", JEV_TRACK="stall")
        if r.returncode != 0 or r.stdout:
            fails.append("outcome: a held answer must print nothing")
        run("settle-age", "mail_ingest_stall", "stall", "7200", "abnormal", "true", "false")
        got = open(out).read() if os.path.exists(out) else ""
        if "outcome/mail_ingest_stall" not in got or '"call":"abc123"' not in got.replace(" ", "") or '"abnormal":false' not in got.replace(" ", ""):
            fails.append("outcome: a quickly resolved stall must post abnormal=false for the call, got %r" % got)
        open(out, "w").close()
        run("settle-age", "mail_ingest_stall", "stall", "7200", "abnormal", "true", "false")
        if open(out).read():
            fails.append("outcome: posted twice for one call")
        run("mail_ingest_stall", "age_hours=30", JEV_TRACK="stall")
        run("settle-age", "mail_ingest_stall", "stall", "0", "abnormal", "true", "false")
        if '"abnormal":true' not in open(out).read().replace(" ", ""):
            fails.append("outcome: a stall past the threshold must post abnormal=true")


def main():
    if "--capture-only" in sys.argv:
        only = sys.argv[sys.argv.index("--capture-only") + 1].split(",")
        gold = json.load(open(GOLD)) if os.path.exists(GOLD) else {}
        gold.update({n: run_dag(n, None) for n in only})
        json.dump(gold, open(GOLD, "w"), indent=1)
        print("captured", only)
        return 0
    if "--capture" in sys.argv:
        json.dump({n: run_dag(n, None) for n in CASES}, open(GOLD, "w"), indent=1)
        print("captured", GOLD)
        return 0
    gold = json.load(open(GOLD))
    fails = []
    for name in CASES:
        if not gold[name] or not any(gold[name]):
            fails.append("%s: golden has no publish at all" % name)
        for label, ans in ANSWERS.items():
            got = run_dag(name, ans)
            if got != gold[name]:
                fails.append("%s [%s]: payloads differ from today's\n  got  %r\n  want %r" % (name, label, got, gold[name]))
        op = {"ok": True, "use": "x", "results": {"q": {"type": "noul", "value": True, "p": 0.97, "confident": True},
                                                  "abnormal": {"type": "noul", "value": True, "p": 0.97, "confident": True},
                                                  "anomalous": {"type": "noul", "value": True, "p": 0.97, "confident": True},
                                                  "attention": {"type": "noul", "value": True, "p": 0.97, "confident": True}}}
        got = run_dag(name, json.dumps(op))
        if not any("Jev suggests" in l for step in got for l in step):
            fails.append("%s: an opinion never reaches the alert" % name)
    for ans in ANSWERS.values():  # the helper never fails its caller
        r = subprocess.run(["sh", os.path.join(HERE, "lib", "jev-ask.sh"), "mail_ingest_stall", "age_hours=3"],
                           env=dict(os.environ, JEV_SIDECAR_URL="http://127.0.0.1:9", JEV_ASK_TIMEOUT="1", NTFY_URL="http://127.0.0.1:9",
                                    TMPDIR=tempfile.mkdtemp()), capture_output=True)
        if r.returncode != 0 or r.stdout:
            fails.append("jev-ask.sh must exit 0 and print nothing when the sidecar is down")
        break
    outcome_test(fails)
    for f in fails:
        print("FAIL", f)
    print("FAILED" if fails else "PASS")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
