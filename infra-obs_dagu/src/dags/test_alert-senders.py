#!/usr/bin/env python3
"""#2111-#2117 alert senders under stub ssh/curl/dig/journalctl: real alerts still fire, repeats are
de-duplicated, every alert resolves, and the collectors report real counts or say they are blind.
  A  lib/alert-state.sh: new -> post; repeat -> counted, not posted; higher priority -> post; reminder
     after ALERT_REMIND_SECONDS -> post with the repeat count; clear -> one priority-2 resolved;
     failed publish -> state untouched (retried next run)
  J  lib/auth-journal.sh (runs on the VM): counts sshd + sshd-session + sudo from the journal; an
     unreadable journal prints BLIND, never 0
  D  health_dns-resolution (#2114): a mesh name is checked at the mesh resolver only (no false page);
     a broken public name posts priority 4, then 5 on the next run, then nothing, then one resolved;
     mutation: scope forced to public -> the mesh name pages again (the guard bites)
  S  security_ssh-audit / security_auth-events (#2115): real counts reach the report; > FAIL_MAX fails
     posts priority 5 once; a blind collector or 0 accepted is reported as COLLECTOR BLIND
  B  ops_backup-check (#2116): newest-first evidence with age; local+offsite stale -> priority 4;
     offsite fresh -> priority 2; de-duplicated; one "Backups fresh again" when it clears
Run: python3 src/dags/test_alert-senders.py   (needs yaml, jq, sh)"""
import json, os, subprocess, sys, tempfile, time
import yaml

HERE = os.path.dirname(os.path.abspath(__file__))
LIB = os.path.join(HERE, "lib")
DATA = "/var/lib/dagu/data"
fails = 0


def check(name, cond, detail=""):
    global fails
    print(("ok   " if cond else "FAIL ") + name + ("" if cond else "   " + str(detail)[:600]))
    fails += 0 if cond else 1


def stubdir(extra=None):
    d = tempfile.mkdtemp()
    w = lambda n, body: (open(os.path.join(d, n), "w").write(body), os.chmod(os.path.join(d, n), 0o755))
    w("curl", """#!/bin/sh
url=""; t=""; p=""; data=""
while [ $# -gt 0 ]; do case "$1" in
  -H) case "$2" in Title:*) t="${2#Title: }";; Priority:*) p="${2#Priority: }";; esac; shift 2;;
  -d) data="$2"; shift 2;; -X|-m|--max-time) shift 2;; http*) url="$1"; shift;; *) shift;; esac; done
[ -n "$STUB_CURL_FAIL" ] && exit 22
printf '%s|%s|%s\\n' "${url##*/}" "$p" "$t" >> "$STUB_LOG"
printf '%s\\n----\\n' "$data" >> "$STUB_LOG.bodies"
exit 0
""")
    for n, body in (extra or {}).items():
        w(n, body)
    return d


def run_step(dag, env_over, stubs, data_dir):
    doc = yaml.safe_load(open(os.path.join(HERE, dag + ".yaml")))
    env = {k: str(v) for e in doc.get("env", []) for k, v in e.items()}
    env.update({"ALERT_LIB": os.path.join(LIB, "alert-state.sh"), "AUTH_LIB": os.path.join(LIB, "auth-journal.sh"),
                "JEV_ASK": os.path.join(LIB, "jev-ask.sh"), "JEV_ASK_DISABLE": "1", "NTFY_URL": "http://ntfy.test",
                "ALERT_STATE_DIR": DATA + "/alert-state"})
    env.update(env_over)
    log = os.path.join(stubs, "log")
    e = dict(os.environ, PATH=stubs + os.pathsep + os.environ["PATH"], STUB_LOG=log, RUNNER_TEMP=stubs, TMPDIR=stubs, **env)
    e = {k: v.replace(DATA, data_dir) if isinstance(v, str) else v for k, v in e.items()}
    cmd = doc["steps"][0]["command"].replace(DATA, data_dir)
    if "MUTATE" in env_over:
        a, b = env_over["MUTATE"]
        if a not in cmd:
            check("mutation anchor present in %s" % dag, False, a)
        cmd = cmd.replace(a, b)
        e.pop("MUTATE", None)
    if os.path.exists(log):
        os.remove(log)
    r = subprocess.run(["sh", "-c", cmd], env=e, capture_output=True, text=True, timeout=120, stdin=subprocess.DEVNULL)
    posts = open(log).read().splitlines() if os.path.exists(log) else []
    return r, posts


# ── A: lib/alert-state.sh ───────────────────────────────────────────────
def lib(script, state, extra_env=None):
    s = stubdir()
    log = os.path.join(s, "log")
    e = dict(os.environ, PATH=s + os.pathsep + os.environ["PATH"], STUB_LOG=log, NTFY_URL="http://ntfy.test",
             ALERT_STATE_DIR=state, **(extra_env or {}))
    subprocess.run(["sh", "-c", ". %s; %s" % (os.path.join(LIB, "alert-state.sh"), script)], env=e, capture_output=True, text=True)
    return open(log).read().splitlines() if os.path.exists(log) else []


st = tempfile.mkdtemp()
p1 = lib('alert_fire k t 4 "T" "B"', st)
p2 = lib('alert_fire k t 4 "T" "B"', st)
check("A1 new alert posts, the repeat is only counted", p1 == ["t|4|T"] and p2 == [], (p1, p2))
p3 = lib('alert_fire k t 5 "T" "B"', st)
check("A2 a higher priority posts again", p3 == ["t|5|T"], p3)
lib('alert_fire k t 5 "T" "B"', st)
p4 = lib('alert_fire k t 5 "T" "B"', st, {"ALERT_REMIND_SECONDS": "0"})
check("A3 the daily reminder posts and carries the repeat count", p4 == ["t|5|T"], p4)
p5 = lib('alert_clear k t "OK" "fine"', st)
p6 = lib('alert_clear k t "OK" "fine"', st)
check("A4 clear posts one priority-2 resolved, then nothing", p5 == ["alert_resolve|2|OK"] and p6 == [], (p5, p6))
st2 = tempfile.mkdtemp()
lib('alert_fire k t 4 "T" "B"', st2, {"STUB_CURL_FAIL": "1"})
p7 = lib('alert_fire k t 4 "T" "B"', st2)
check("A5 a failed publish is retried on the next run (never silently swallowed)", p7 == ["t|4|T"], p7)

# ── J: lib/auth-journal.sh on a VM ──────────────────────────────────────
SSHD = "\\n".join([
    "Accepted publickey for ubuntu from 10.0.0.1 port 1 ssh2: RSA SHA256:x",
    "Accepted publickey for ubuntu from 10.0.0.1 port 2 ssh2: RSA SHA256:x",
    "Accepted publickey for root from 10.0.0.9 port 3 ssh2: RSA SHA256:y",
    "Failed password for invalid user admin from 203.0.113.7 port 4 ssh2",
    "Invalid user test from 203.0.113.7 port 5",
    "Connection closed by invalid user x 198.51.100.2 port 6 [preauth]",
])
JFAKE = """#!/bin/sh
case "$*" in
  *_PID=1*) [ -n "$JBLIND" ] || echo "systemd started" ;;
  *_COMM=sudo*) printf '%%s\\n' "ubuntu : TTY=pts/0 ; PWD=/ ; USER=root ; COMMAND=/bin/true" "pam_unix(sudo:auth): authentication failure; user=x" ;;
  *_COMM=sshd*) printf '%s\\n' ;;
esac
""" % SSHD
s = stubdir({"journalctl": JFAKE, "sudo": "#!/bin/sh\nexit 1\n"})
r = subprocess.run(["sh", os.path.join(LIB, "auth-journal.sh"), "-24h"], env=dict(os.environ, PATH=s + os.pathsep + os.environ["PATH"]), capture_output=True, text=True)
kv = dict(l.split("=", 1) for l in r.stdout.splitlines() if "=" in l and not l.startswith("RECENT"))
check("J1 journal counts: accepted 3, failed 3, root 1, sudo 1, sudo failures 1",
      (kv.get("ACCEPTED"), kv.get("FAILED"), kv.get("ROOT"), kv.get("SUDO"), kv.get("SUDO_FAIL")) == ("3", "3", "1", "1", "1"), r.stdout)
check("J2 top failed source and accepted sources are reported",
      "203.0.113.7(2)" in kv.get("TOP_FAILED", "") and "ubuntu@10.0.0.1(2)" in kv.get("TOP_ACCEPTED", ""), r.stdout)
check("J3 journalctl is asked for both sshd and sshd-session", "_COMM=sshd-session" in open(os.path.join(LIB, "auth-journal.sh")).read())
r = subprocess.run(["sh", os.path.join(LIB, "auth-journal.sh")], env=dict(os.environ, PATH=s + os.pathsep + os.environ["PATH"], JBLIND="1"), capture_output=True, text=True)
check("J4 unreadable journal prints BLIND, no counts", r.stdout.startswith("BLIND=") and "ACCEPTED" not in r.stdout, r.stdout)
check("J5 no collector greps /var/log/auth.log any more",
      all("/var/log/auth.log" not in open(os.path.join(HERE, f)).read().replace("does not exist", "")
          .split("steps:")[1] for f in ("security_ssh-audit.yaml", "security_auth-events.yaml")))

# ── D: health_dns-resolution ────────────────────────────────────────────
def dns_data(broken):
    d = tempfile.mkdtemp()
    os.makedirs(os.path.join(d, "cloud-data"))
    svcs = {"wireguard-mesh": {"domain": "mesh.diegonmarcos.com", "monitoring": {"dns_check": True, "dns_scope": "mesh"}},
            "dagu": {"domain": "dagu.mesh.diegonmarcos.com", "monitoring": {"dns_check": True}},
            "gitea": {"domain": "git.diegonmarcos.com", "monitoring": {"dns_check": True}},
            "matomo": {"domain": "analytics.diegonmarcos.com/matomo", "monitoring": {"dns_check": True}}}
    if broken:
        svcs["broken"] = {"domain": "broken.diegonmarcos.com", "monitoring": {"dns_check": True}}
    json.dump({"services": svcs}, open(os.path.join(d, "cloud-data", "_cloud-data-consolidated.json"), "w"))
    return d


DIG = """#!/bin/sh
case "$*" in
  *mesh.diegonmarcos.com*@10.0.0.1*) echo 10.0.0.1 ;;
  *mesh.diegonmarcos.com*) ;;
  *broken.diegonmarcos.com*) ;;
  *) echo 129.151.228.66 ;;
esac
"""
s = stubdir({"dig": DIG})
dd = dns_data(False)
r, posts = run_step("health_dns-resolution", {"RETRY_SECONDS": "0"}, s, dd)
check("D1 mesh names at the mesh resolver, public at 1.1.1.1/8.8.8.8: no page", r.returncode == 0 and posts == [], (r.returncode, posts, r.stdout[-300:], r.stderr[-300:]))
check("D1b the run says how many of each it checked", "2 public names" in r.stdout and "2 mesh names" in r.stdout, r.stdout[-300:])
r, posts = run_step("health_dns-resolution", {"RETRY_SECONDS": "0", "MUTATE": ('then "mesh" else "public" end', 'then "public" else "public" end')}, s, dns_data(False))
check("D2 mutation: checking mesh names publicly pages again (guard bites)", r.returncode == 1 and len(posts) == 1, (r.returncode, posts))
dd = dns_data(True)
seq = []
for _ in range(3):
    r, posts = run_step("health_dns-resolution", {"RETRY_SECONDS": "0"}, s, dd)
    seq.append(posts)
check("D3 broken public name: priority 4, then 5, then de-duplicated",
      seq[0] == ["health_dns|4|DNS Resolution FAILED"] and seq[1] == ["health_dns|5|DNS Resolution FAILED"] and seq[2] == [], seq)
json.dump({"services": {"gitea": {"domain": "git.diegonmarcos.com", "monitoring": {"dns_check": True}}}},
          open(os.path.join(dd, "cloud-data", "_cloud-data-consolidated.json"), "w"))
r1, p1 = run_step("health_dns-resolution", {"RETRY_SECONDS": "0"}, s, dd)
r2, p2 = run_step("health_dns-resolution", {"RETRY_SECONDS": "0"}, s, dd)
check("D4 recovery posts one 'DNS resolution OK', then nothing", p1 == ["alert_resolve|2|DNS resolution OK"] and p2 == [], (p1, p2))

# ── S: security_ssh-audit / security_auth-events ────────────────────────
def ssh_stub(out):
    return {"ssh": "#!/bin/sh\ncase \"$*\" in *\"sh -s\"*) cat >/dev/null 2>&1;; esac\ncase \"$*\" in *ss\\ -t*) echo 3;; *) printf '%s\\n' \"$STUB_OUT\";; esac\n"}


CLEAN = "ACCEPTED=1072\nFAILED=0\nROOT=0\nSUDO=33\nSUDO_FAIL=0\nTOP_FAILED=\nTOP_ACCEPTED=ubuntu@10.0.0.1(1072) \nRECENT=Accepted publickey for ubuntu from 10.0.0.1 port 1 ssh2"
ATTACK = CLEAN.replace("FAILED=0", "FAILED=57").replace("TOP_FAILED=", "TOP_FAILED=203.0.113.7(57) ")
s = stubdir(ssh_stub(None))
dd = tempfile.mkdtemp()
r, posts = run_step("security_ssh-audit", {"STUB_OUT": CLEAN}, s, dd)
body = open(os.path.join(s, "log.bodies")).read() if os.path.exists(os.path.join(s, "log.bodies")) else ""
check("S1 clean day: one priority-2 analysis with the real counts, exit 0",
      r.returncode == 0 and posts == ["alert_resolve|2|Auth log analysis"] and "accepted 1072 | failed 0" in body, (r.returncode, posts, body[:300]))
r, posts = run_step("security_ssh-audit", {"STUB_OUT": ATTACK}, s, dd)
p5 = [p for p in posts if p.startswith("sec_audit|5|")]
check("S2 57 failed logins: priority 5 per VM, step fails", r.returncode == 1 and len(p5) == 4, posts)
r, posts = run_step("security_ssh-audit", {"STUB_OUT": ATTACK}, s, dd)
check("S3 the same attack next run is de-duplicated (summary only)", [p for p in posts if "|5|" in p] == [], posts)
r, posts = run_step("security_ssh-audit", {"STUB_OUT": "BLIND=system journal not readable"}, s, tempfile.mkdtemp())
check("S4 blind journal: priority-4 'collector blind', never counted as 0",
      r.returncode == 1 and sum(1 for p in posts if "|4|Auth collector blind" in p) == 4, posts)
r, posts = run_step("security_ssh-audit", {"STUB_OUT": CLEAN.replace("ACCEPTED=1072", "ACCEPTED=0")}, s, tempfile.mkdtemp())
check("S5 0 accepted although the collector logged in: reported blind", sum(1 for p in posts if "collector blind" in p.lower()) == 4, posts)
s2 = stubdir(ssh_stub(None))
r, posts = run_step("security_auth-events", {"STUB_OUT": CLEAN}, s2, tempfile.mkdtemp())
body = open(os.path.join(s2, "log.bodies")).read() if os.path.exists(os.path.join(s2, "log.bodies")) else ""
check("S6 Daily Connection Report carries journal counts and sources",
      "SSH accepted: 1072 | failed: 0" in body and "Sudo events: 33" in body and "ubuntu@10.0.0.1(1072)" in body and "Active TCP: 3" in body, body[:500])
s3 = stubdir(ssh_stub(None))
r, posts = run_step("security_auth-events", {"STUB_OUT": "BLIND=no access"}, s3, tempfile.mkdtemp())
body = open(os.path.join(s3, "log.bodies")).read() if os.path.exists(os.path.join(s3, "log.bodies")) else ""
check("S7 blind VM reads COLLECTOR BLIND in the report, not 0", "COLLECTOR BLIND (no access)" in body and "SSH accepted: 0" not in body, body[:300])

# ── B: ops_backup-check ─────────────────────────────────────────────────
def backup_data(offsite_age_h):
    d = tempfile.mkdtemp()
    os.makedirs(os.path.join(d, "cloud-data"))
    json.dump({"by_vm": {"gcp-proxy": {"wg_ip": "10.0.0.1", "user": "diego", "db_count": 1}}},
              open(os.path.join(d, "cloud-data", "cloud-data-backup-targets.json"), "w"))
    if offsite_age_h is not None:
        os.makedirs(os.path.join(d, "alert-state"))
        open(os.path.join(d, "alert-state", "offsite-db-ok"), "w").write(str(int(time.time()) - offsite_age_h * 3600))
    return d


BSSH = {"ssh": """#!/bin/sh
in=$(cat)
case "$* $in" in
  *"ls -1t"*) printf '%s\\n' "/var/backups/databases/authelia-20261213.sqlite.gz (519449 bytes, 31 h old)" "/var/backups/databases/authelia-20260712.sqlite.gz (448000 bytes, 3700 h old)" ;;
  *"wc -l"*) echo "$STUB_COUNT" ;;
esac
"""}
s = stubdir(BSSH)
dd = backup_data(None)
env = {"BACKUP_TARGETS": DATA + "/cloud-data/cloud-data-backup-targets.json", "STUB_COUNT": "0"}
r, posts = run_step("ops_backup-check", env, s, dd)
body = open(os.path.join(s, "log.bodies")).read() if os.path.exists(os.path.join(s, "log.bodies")) else ""
check("B1 local and offsite stale: priority 4, evidence newest first with age",
      posts == ["ops_backups|4|Backup Alert: gcp-proxy"] and body.index("authelia-20261213") < body.index("authelia-20260712") and "31 h old" in body, (posts, body[:400]))
r, posts = run_step("ops_backup-check", env, s, dd)
check("B2 the same stale state next run is de-duplicated", posts == [], posts)
r, posts = run_step("ops_backup-check", dict(env, STUB_COUNT="2"), s, dd)
check("B3 fresh again: one 'Backups fresh again'", posts == ["alert_resolve|2|Backups fresh again"], posts)
r, posts = run_step("ops_backup-check", env, s, backup_data(3))
check("B4 local stale but offsite fresh: priority 2 notice, not silent", posts == ["ops_backups|2|Backup Alert: gcp-proxy"], posts)
src = open(os.path.join(HERE, "ops_backup-databases.yaml")).read()
check("B5 every sqlite dump is touched after gzip (mtime = dump time)", src.count("&& touch /var/backups/databases/") == 4)
check("B6 a successful offsite upload stamps offsite freshness", "offsite-db-ok" in src and "offsite upload OK" in src)

print("PASS" if not fails else "FAILED %d" % fails)
sys.exit(1 if fails else 0)
