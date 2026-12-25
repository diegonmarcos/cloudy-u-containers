#!/usr/bin/env python3
"""#2331 lib/mail-tls-sync.sh with real openssl certificates and fake ssh, curl (JMAP and ntfy), docker and s_client:
  - unchanged certificate: nothing written, no JMAP call, no signal;
  - changed: stalwart's files and store are replaced and hot reloaded, maddy gets no signal when it reloaded itself,
    SIGUSR2 once when it did not; nothing is ever restarted; the password is never on a command line;
  - a reload that does not take effect rolls back; a bad, older or mismatched source changes nothing;
  - a served certificate inside 21 days raises one alert, repeated runs do not repost, renewal resolves it.
Each rule is red under a mutant. The DAG's ports match both services' build.json.
Run: python3 src/dags/test_ops_maddy-tls-sync.py   (needs yaml, jq, openssl, sh)"""
import json, os, pathlib, shutil, subprocess, sys, tempfile
import yaml

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[2]
SCRIPT = (HERE / "lib/mail-tls-sync.sh").read_text()
DAG = yaml.safe_load((HERE / "ops_maddy-tls-sync.yaml").read_text())
ENV = {k: str(v) for e in DAG["env"] for k, v in e.items()}
MADDY, STALWART = ENV["MADDY_ENDPOINTS"].split(), ENV["STALWART_ENDPOINTS"].split()
PASSWORD = 'pa"ss\\word-probe'
OPENSSL = shutil.which("openssl")
fails = []


def check(ok, what, detail=""):
    print(("ok   " if ok else "FAIL ") + what + ("" if ok else "\n" + str(detail)[-1500:]))
    if not ok:
        fails.append(what)


CERTS = pathlib.Path(tempfile.mkdtemp())


def cert(name, days, san="*.diegonmarcos.com"):
    c, k = CERTS / f"{name}.pem", CERTS / f"{name}.key"
    subprocess.run([OPENSSL, "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
                    "-days", str(days), "-subj", "/CN=t", "-addext", f"subjectAltName=DNS:{san}",
                    "-keyout", str(k), "-out", str(c)], check=True, capture_output=True)
    return c.read_text(), k.read_text()


OLD, NEW, SOON, BAD, DEAD = (cert("old", 34), cert("new", 90), cert("soon", 10), cert("bad", 90, "diegonmarcos.com"),
                             cert("dead", 1))
MIXED = (NEW[0], OLD[1])

FAKE_OPENSSL = f"""#!/bin/sh
[ "$1" = s_client ] || exec {OPENSSL} "$@"
while [ $# -gt 0 ]; do [ "$1" = -connect ] && hp="$2"; shift; done
cat "$FAKE/served/$hp" 2>/dev/null
"""
FAKE_SSH = """#!/bin/sh
while [ $# -gt 0 ]; do case "$1" in -i|-o) shift 2 ;; *) break ;; esac; done
echo "$1 $2" >> "$FAKE/ssh.log"
shift
exec sh -c "$*"
"""
FAKE_SUDO = '#!/bin/sh\nexec "$@"\n'
FAKE_DOCKER = """#!/usr/bin/env python3
import os, sys, pathlib
fake = pathlib.Path(os.environ["FAKE"])
with open(fake / "docker.log", "a") as f:
    f.write(" ".join(sys.argv[1:]) + "\\n")
if sys.argv[1:] == ["kill", "-s", "USR2", "maddy"] and os.environ["MADDY_ON_SIGNAL"] == "1":
    for e in os.environ["MADDY_ENDPOINTS"].split():
        (fake / "served" / e.split("/")[0]).write_text((fake / "src/fullchain.pem").read_text())
"""
FAKE_CURL = """#!/usr/bin/env python3
import json, os, sys, pathlib
fake = pathlib.Path(os.environ["FAKE"])
a = sys.argv[1:]
with open(fake / "argv.log", "a") as f:
    f.write(json.dumps(a) + "\\n")
url = [x for x in a if x.startswith("http")][0]
if "ntfy" in url or url.endswith("8090/" + url.rsplit("/", 1)[1]):
    with open(fake / "ntfy.log", "a") as f:
        f.write(url.rsplit("/", 1)[1] + "|" + a[a.index("-d") + 1].replace("\\n", " ") + "\\n")
    sys.exit(0)
cfg = sys.stdin.read()
want = 'user = "me@diegonmarcos.com:' + os.environ["WANT_PW"].replace("\\\\", "\\\\\\\\").replace('"', '\\\\"') + '"\\n'
if cfg != want or os.environ["LOGIN_FAILS"] == "1":
    sys.exit(22)
out = pathlib.Path(a[a.index("-o") + 1])
if url.endswith("/jmap/session"):
    out.write_text(json.dumps({"primaryAccounts": {"urn:stalwart:jmap": "a1"}}))
    sys.exit(0)
body = json.loads(pathlib.Path(a[a.index("--data-binary") + 1][1:]).read_text())
name, args, _ = body["methodCalls"][0]
with open(fake / "jmap.log", "a") as f:
    f.write(name + (" " + args["create"]["a"]["@type"] if name == "x:Action/set" else "") + "\\n")
if name == "x:Certificate/get":
    res = {"list": [{"id": "c1"}]}
elif name == "x:Certificate/set":
    p = args["update"]["c1"]
    (fake / "store.pem").write_text(p["certificate"]["value"] + "\\n")
    res = {"updated": {"c1": None}}
else:
    res = {"created": {"a": {}}}
    if args["create"]["a"]["@type"] == "ReloadTlsCertificates" and os.environ["RELOAD_WORKS"] == "1":
        for e in os.environ["STALWART_ENDPOINTS"].split():
            (fake / "served" / e.split("/")[0]).write_text((fake / "store.pem").read_text())
out.write_text(json.dumps({"methodResponses": [[name, res, "0"]]}))
"""


class World:
    def __init__(self, source=NEW, stalwart=NEW, maddy=NEW, dst=None, script=SCRIPT, **flags):
        self.t = pathlib.Path(tempfile.mkdtemp())
        for d in ("bin", "served", "src", "dst", "state", "tmp"):
            (self.t / d).mkdir()
        for n, body in (("openssl", FAKE_OPENSSL), ("ssh", FAKE_SSH), ("sudo", FAKE_SUDO), ("docker", FAKE_DOCKER), ("curl", FAKE_CURL)):
            (self.t / "bin" / n).write_text(body)
            (self.t / "bin" / n).chmod(0o755)
        (self.t / "script.sh").write_text(script)
        for d, pair in (("src", source), ("dst", dst or stalwart)):
            (self.t / d / "fullchain.pem").write_text(pair[0])
            (self.t / d / "privkey.pem").write_text(pair[1])
        for eps, pair in ((MADDY, maddy), (STALWART, stalwart)):
            for e in eps:
                (self.t / "served" / e.split("/")[0]).write_text(pair[0])
        self.env = dict(os.environ, **ENV)
        self.env.update(PATH=f"{self.t}/bin:{os.environ['PATH']}", FAKE=str(self.t), TMPDIR=str(self.t / "tmp"),
                        ALERT_LIB=str(HERE / "lib/alert-state.sh"), ALERT_STATE_DIR=str(self.t / "state"),
                        RSYNC_SSH="ssh -i key -o X=y", SRC_DIR=str(self.t / "src"), DST_DIR=str(self.t / "dst"),
                        STALWART_LOGIN_PASSWORD=PASSWORD, WANT_PW=PASSWORD, MADDY_WAIT="0", STALWART_WAIT="0", POLL="1",
                        RELOAD_WORKS="1", MADDY_ON_SIGNAL="1", LOGIN_FAILS="0")
        self.env.update(flags)

    def run(self):
        p = subprocess.run(["sh", str(self.t / "script.sh")], env=self.env, capture_output=True, text=True, timeout=120)
        self.rc, self.out = p.returncode, p.stdout + p.stderr
        return self

    def log(self, n):
        return (self.t / n).read_text().splitlines() if (self.t / n).exists() else []

    def dst(self):
        return (self.t / "dst/fullchain.pem").read_text(), (self.t / "dst/privkey.pem").read_text()

    def served(self, eps):
        return {(self.t / "served" / e.split("/")[0]).read_text() for e in eps}


class Red(Exception):
    pass


def rules(script, stop=False):
    """name -> (holds, detail) for every scenario; with stop, raise at the first one that does not hold."""
    r = {}

    def rule(name, w, ok):
        r[name] = (bool(ok), f"rc={w.rc}\n{w.out}")
        if stop and not ok:
            raise Red(name)

    w = World(script=script).run()
    rule("unchanged: no write, no JMAP, no signal, no alert", w, w.rc == 0 and not w.log("jmap.log") and not w.log("docker.log")
         and not w.log("ntfy.log") and not any("tee" in l or "cp -p" in l for l in w.log("ssh.log")))

    w = World(stalwart=OLD, script=script).run()
    rule("changed: files + store replaced, ReloadTlsCertificates, ports serve the new one", w,
         w.rc == 0 and w.dst() == NEW and w.served(STALWART) == {NEW[0]}
         and w.log("jmap.log") == ["x:Certificate/get", "x:Certificate/set", "x:Action/set ReloadTlsCertificates"]
         and (w.t / "dst/fullchain.pem.prev").read_text() == OLD[0])
    rule("changed: maddy reloaded itself, no signal; nothing restarted", w, not w.log("docker.log"))
    rule("the password is never on a command line or in the output", w,
         "probe" not in "".join(w.log("argv.log") + w.log("ssh.log")) + w.out)

    w = World(maddy=OLD, script=script).run()
    rule("maddy stale: its reload signal once, no restart", w,
         w.rc == 0 and w.log("docker.log") == ["kill -s USR2 maddy"] and w.served(MADDY) == {NEW[0]} and not w.log("jmap.log"))

    w = World(maddy=OLD, script=script, MADDY_ON_SIGNAL="0").run()
    rule("maddy never reloads: the run fails, never restarts", w, w.rc == 1 and w.log("docker.log") == ["kill -s USR2 maddy"])

    w = World(stalwart=OLD, script=script, RELOAD_WORKS="0").run()
    rule("reload without effect: previous files and stored certificate restored, run fails", w,
         w.rc == 1 and w.dst() == OLD and (w.t / "store.pem").read_text() == OLD[0])

    w = World(stalwart=OLD, script=script, LOGIN_FAILS="1").run()
    rule("admin login fails: nothing changed, run fails", w, w.rc == 1 and w.dst() == OLD)

    for label, src in (("apex-only", BAD), ("expired", DEAD), ("key mismatch", MIXED)):
        w = World(source=src, stalwart=OLD, maddy=OLD, script=script, MADDY_ON_SIGNAL="0").run()
        rule(f"{label} source: stalwart untouched, run fails", w, w.rc == 1 and w.dst() == OLD and not w.log("jmap.log"))

    w = World(source=OLD, stalwart=NEW, maddy=OLD, script=script).run()
    rule("source older than served: not overwritten, run fails", w, w.rc == 1 and w.dst() == NEW and not w.log("jmap.log"))

    w = World(source=SOON, stalwart=SOON, maddy=SOON, script=script).run()
    first = (w.rc, w.log("ntfy.log"))
    w.run()
    rule("served certificate inside 21 days: one alert, not reposted", w,
         first[0] == 0 and w.rc == 0 and len(first[1]) == 1 and first[1][0].startswith("infra_mail-health|")
         and "10.0.0.6:2465" in first[1][0] and w.log("ntfy.log") == first[1])
    for eps in (MADDY, STALWART):
        for e in eps:
            (w.t / "served" / e.split("/")[0]).write_text(NEW[0])
    for d, pair in (("src", NEW), ("dst", NEW)):
        (w.t / d / "fullchain.pem").write_text(pair[0])
        (w.t / d / "privkey.pem").write_text(pair[1])
    w.run()
    rule("renewed certificate resolves the alert", w, w.rc == 0 and any(l.startswith("alert_resolve|") for l in w.log("ntfy.log")[-1:]))

    w = World(script=script)
    (w.t / "served" / STALWART[0]).unlink()
    w.run()
    rule("a port with no certificate fails the run", w, w.rc == 1)
    return r


real = rules(SCRIPT)
for name, (ok, detail) in real.items():
    check(ok, name, detail)

MUTANTS = {
    "no fingerprint gate (uploads every run)": ('if [ "$_files$_store" = 00 ]; then', '_store=1; if false; then'),
    "no hot reload": ('"@type": "ReloadTlsCertificates"', '"@type": "ReloadSettings"'),
    "restart instead of reload signal": ('docker kill -s USR2 maddy', 'docker restart maddy'),
    "no rollback": ('if [ "$_files" = 1 ]; then restore_files', 'if false; then restore_files'),
    "no older-certificate guard": ('if expr "$(not_after "$T/probe.pem")"', 'if false && expr "$(not_after "$T/probe.pem")"'),
    "no SAN check": ('grep -qxF "DNS:*.$CERT_DOMAIN"', 'grep -q DNS'),
    "no key match": ('[ -n "$_pub" ] && [ "$_pub" = "$(openssl x509 -in "$T/src.pem" -noout -pubkey)" ]', 'true'),
    "alert threshold 1 day": ('ALERT_DAYS="${ALERT_DAYS:-21}"', 'ALERT_DAYS="${ALERT_DAYS:-1}"'),
    "password on the command line": ('curl -sfk -m 30 -K - "$@"', 'curl -sfk -m 30 -u "$STALWART_USER:$STALWART_LOGIN_PASSWORD" -K - "$@"'),
}
for name, (old, new) in MUTANTS.items():
    assert old in SCRIPT, name
    try:
        rules(SCRIPT.replace(old, new), stop=True)
        check(False, f"mutant '{name}' is red", "survived")
    except Red as e:
        check(True, f"mutant '{name}' is red ({e})")

# The DAG: one step, no depends (#2331's load error), and every TLS port of both services.
check(all("depends" not in s for s in DAG["steps"]), "the DAG has no depends under the chain type")
for svc, ip, eps, skip in (("user-comm_tools-maddy", "10.0.0.3", MADDY, ()), ("user-comm_tools-stalwart", "10.0.0.6", STALWART, ("imap_ssl_proxy", "smtp_ssl_proxy", "jmap_mesh_http"))):
    declared = json.loads((ROOT / svc / "build.json").read_text())["containers"]["app"]["extra_ports"]
    want = {p["port"] for p in declared if p["service"] not in skip and p["service"] != "smtp_mx_direct"}
    have = {int(e.split("/")[0].split(":")[1]) for e in eps}
    check(want == have and all(e.startswith(ip + ":") for e in eps), f"{svc}: probed ports are the declared TLS ports", f"{want} != {have}")

print("FAILED" if fails else "PASS")
sys.exit(1 if fails else 0)
