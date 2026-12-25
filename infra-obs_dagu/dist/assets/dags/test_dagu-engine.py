#!/usr/bin/env python3
"""#2259: the DAGs, base.yaml and compose env run on the Dagu release the Dockerfile pins, proven with that release
binary (downloaded here; runs in CI):
  - `dagu validate` accepts every DAG;
  - a fixture DAG using the constructs of the real ones (env referencing env, container env through
    DAGU_ENV_PASSTHROUGH, multi-line commands, continue_on, depends) behaves as on BASELINE, the release before;
  - a failed run posts once to ntfy and mails once, through lib/mail-failure.sh with the step log attached, and Dagu's
    own mailer opens no SMTP connection (red by a mutant that puts error_mail back);
  - the server, with compose.nix's environment, answers the edge and mesh Host names and refuses a foreign one (red by
    a mutant without DAGU_ALLOWED_HOSTS), and takes ntfy-bridge's start request.
Run: python3 src/dags/test_dagu-engine.py   (exit 0 = pass)"""
import io, json, os, pathlib, platform, re, shutil, signal, socket, subprocess, sys, tarfile, tempfile, threading, time
import urllib.error, urllib.request

SVC = pathlib.Path(__file__).resolve().parents[2]
BASELINE = "2.5.0"
PINNED = re.search(r"releases/download/v([0-9.]+)/dagu_\1_linux", (SVC / "src/code/Dockerfile").read_text()).group(1)
BASE = (SVC / "src/templates/base.yaml.tpl").read_text()
COMPOSE = (SVC / "src/compose.nix").read_text()
BUILD = json.loads((SVC / "build.json").read_text())
STEP_ENV = re.findall(r'"([A-Z0-9_]+)"', re.sub(r"#.*", "", re.search(r"stepEnv = \[(.*?)\];", COMPOSE, re.S).group(1)))
fails = []
# #2331 does not load on the deployed Dagu either (`depends` without `type: graph`, so it has never run). Enabling it
# restarts two mail servers daily, so the upgrade keeps it as it was; this entry goes when #2331 fixes the file.
KNOWN_BROKEN = {"ops_maddy-tls-sync.yaml": "depends field is not allowed for DAGs with type 'chain'"}


def check(ok, what):
    print(("ok   " if ok else "FAIL ") + what)
    if not ok:
        fails.append(what)


def fetch(version, into):
    arch = {"x86_64": "amd64", "aarch64": "arm64"}[platform.machine()]
    url = f"https://github.com/dagucloud/dagu/releases/download/v{version}/dagu_{version}_linux_{arch}.tar.gz"
    with urllib.request.urlopen(url, timeout=120) as r:
        data = r.read()
    d = into / version
    d.mkdir()
    with tarfile.open(fileobj=io.BytesIO(data)) as t:
        (d / "dagu").write_bytes(t.extractfile("dagu").read())
    (d / "dagu").chmod(0o755)
    return str(d / "dagu")


class Smtp:
    """Counts connections: any one is Dagu's own mailer (the handler's mail goes through a fake curl)."""

    def __init__(self):
        self.hits = 0
        self.s = socket.socket()
        self.s.bind(("127.0.0.1", 0))
        self.s.listen(8)
        self.port = self.s.getsockname()[1]
        threading.Thread(target=self.serve, daemon=True).start()

    def serve(self):
        while True:
            c, _ = self.s.accept()
            self.hits += 1
            c.sendall(b"421 closing\r\n")
            c.close()


# No type and no depends, as most real DAGs: the steps must still run one after the other, in file order.
CHAIN = """schedule: "0 0 1 1 *"
steps:
  - name: first
    command: |
      sleep 2
      echo first >> @OUT@/order
  - name: second
    command: echo second >> @OUT@/order
  - name: shellisms
    command: |
      LOCAL="a b"
      SUB=$(printf sub)
      TICK=`printf tick`
      echo "$LOCAL|${UNSET_ONE:-dflt}|$SUB|$TICK|$((1 + 2))|\\$lit|$HOME_MARK|${#LOCAL}" > @OUT@/shellisms
"""
FIXTURE = """schedule: "0 0 1 1 *"
type: graph
env:
  - SSH: echo ssh
  - A: "x"
  - B: "${A}-y"
mail_on:
  failure: true
  success: false
steps:
  - name: envs
    command: |
      set -u
      echo "B=$B SSH=$SSH TOKEN=$(printenv GITHUB_TOKEN)" > @OUT@/envs
  - name: soft
    depends: [envs]
    continue_on:
      failure: true
    command: |
      false
      echo ran > @OUT@/after-false
  - name: hard
    depends: [soft]
    command: |
      echo step-log-marker
      echo "run=${DAG_RUN_ID:+set}" > @OUT@/hard
      exit 3
  - name: never
    depends: [hard]
    command: echo ran > @OUT@/never
"""
FAKE_NTFY = '#!/bin/sh\nprintf "%s\\n" "$*" >> "$FAKE_DIR/ntfy"\n'
FAKE_MAIL = """#!/bin/sh
cat > /dev/null
up=""; prev=""
for a in "$@"; do [ "$prev" = "--upload-file" ] && up="$a"; prev="$a"; done
echo x >> "$FAKE_DIR/mailed"
cp "$up" "$FAKE_DIR/msg.eml"
"""


def env_for(t, base_text, extra=None):
    (t / "base.yaml").write_text(base_text)
    env = {k: v for k, v in os.environ.items() if not k.startswith("DAGU_")}
    env.update({"DAGU_HOME": str(t / "home"), "DAGU_DAGS_DIR": str(t / "dags"), "DAGU_BASE_CONFIG": str(t / "base.yaml")})
    env.update(extra or {})
    return env


def run_fixture(dagu, restore_error_mail=False, fixture=FIXTURE, drop_chain=False):
    import email, email.policy
    with tempfile.TemporaryDirectory() as tmp:
        t = pathlib.Path(tmp)
        for d in ("home", "dags/lib", "fake", "out", "bin"):
            (t / d).mkdir(parents=True)
        shutil.copy(SVC / "src/dags/lib/mail-failure.sh", t / "dags/lib/mail-failure.sh")
        dag = t / "dags/fixture.yaml"
        dag.write_text(fixture.replace("@OUT@", str(t / "out")))
        for name, body in (("bin/curl", FAKE_NTFY), ("bin/mailcurl", FAKE_MAIL)):
            (t / name).write_text(body)
            (t / name).chmod(0o755)
        smtp = Smtp()
        base = BASE.replace("host: maddy.mesh.diegonmarcos.com", "host: 127.0.0.1") \
            .replace('port: "587"', f'port: "{smtp.port}"') \
            .replace("/var/lib/dagu/dags/lib/", f"{t}/dags/lib/")
        if drop_chain:
            base = base.replace("\ntype: chain\n", "\n")
        if restore_error_mail:
            base = base.replace("handler_on:", "error_mail:\n  from: a@example.com\n  to: b@example.com\nhandler_on:")
        env = env_for(t, base, {
            "PATH": f"{t}/bin:{os.environ['PATH']}", "FAKE_DIR": str(t / "fake"), "MAIL_FAILURE_CURL": str(t / "bin/mailcurl"),
            "MADDY_NOREPLY_PASSWORD": "probe-password", "GITHUB_TOKEN": "probe-token",
            "DAGU_ENV_PASSTHROUGH": ",".join(STEP_ENV + ["FAKE_DIR", "MAIL_FAILURE_CURL"])})
        p = subprocess.run([dagu, "start", str(dag)], env=env, capture_output=True, text=True, timeout=180)
        out = {f.name: f.read_text().strip() for f in (t / "out").iterdir()}
        lines = lambda n: (t / "fake" / n).read_text().splitlines() if (t / "fake" / n).exists() else []
        attached = ""
        if (t / "fake/msg.eml").exists():
            m = email.message_from_bytes((t / "fake/msg.eml").read_bytes(), policy=email.policy.default)
            attached = "".join(x.get_payload(decode=True).decode(errors="replace") for x in m.walk() if x.get_filename())
        rec = {"run_failed": p.returncode != 0, "out": out,
               "ntfy_posts": sum("ci_dagu" in l for l in lines("ntfy")), "mails": len(lines("mailed")),
               "step_log_attached": "step-log-marker" in attached}
        return rec, smtp.hits, p.stdout[-3000:] + p.stderr[-3000:]


def compose_env(port, t):
    env = {}
    for k, v in re.findall(r'^\s*"(DAGU_[A-Z_]+)=(.*)"\s*(?:#.*)?$', COMPOSE, re.M):
        v = v.replace("${buildJson.domain}", BUILD["domain"]).replace("${svc.dagu.ip}", "127.0.0.1") \
            .replace("${toString buildJson.ports.app}", str(port))
        v = re.sub(r"\\\$\{[A-Z_]+(?::-([^}]*))?\}", lambda m: m.group(1) or "", v)
        v = v.replace("/var/lib/dagu", str(t))
        if "${" not in v:
            env[k] = v
    return env


def serve(dagu, drop_allowed=False):
    with tempfile.TemporaryDirectory() as tmp:
        t = pathlib.Path(tmp)
        (t / "dags").mkdir()
        (t / "home").mkdir()
        (t / "dags/fixture.yaml").write_text("steps:\n  - name: a\n    command: 'true'\n")
        s = socket.socket()
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
        s.close()
        cenv = compose_env(port, t)
        if drop_allowed:
            del cenv["DAGU_ALLOWED_HOSTS"]
        env = env_for(t, "shell: /bin/bash\n", cenv)
        env["DAGU_BASE_CONFIG"] = str(t / "base.yaml")
        log = open(t / "server.log", "w")
        p = subprocess.Popen([dagu, "start-all"], env=env, stdout=log, stderr=log, start_new_session=True)

        def status(path, host, method="GET"):
            req = urllib.request.Request(f"http://127.0.0.1:{port}{path}", headers={"Host": host, "Content-Type": "application/json"},
                                         method=method, data=b"{}" if method == "POST" else None)
            try:
                with urllib.request.urlopen(req, timeout=10) as r:
                    return r.status
            except urllib.error.HTTPError as e:
                return e.code

        try:
            for _ in range(60):
                try:
                    status("/", "localhost")
                    break
                except OSError:
                    time.sleep(1)
            res = {h: status("/api/v1/dags", h) for h in (BUILD["domain"], BUILD["dns"], "127.0.0.1", "evil.example.org")}
            res["root"] = status("/", BUILD["domain"])
            res["bridge_start"] = status("/api/v1/dags/fixture/start", f"localhost:{port}", "POST")
            time.sleep(3)
            return res
        except OSError:
            print((t / "server.log").read_text()[-4000:])
            raise
        finally:
            os.killpg(p.pid, signal.SIGTERM)
            try:
                p.wait(30)
            except subprocess.TimeoutExpired:
                os.killpg(p.pid, signal.SIGKILL)


with tempfile.TemporaryDirectory() as tmp:
    tmp = pathlib.Path(tmp)
    new, old = fetch(PINNED, tmp), fetch(BASELINE, tmp)

    (tmp / "v/home").mkdir(parents=True)
    shutil.copytree(SVC / "src/dags", tmp / "v/dags")
    # with the real base config: a DAG using `depends` without `type: graph` does not load under its `type: chain`
    venv = env_for(tmp / "v", BASE)
    dags = sorted((tmp / "v/dags").glob("*.yaml"))
    bad = []
    for f in dags:
        p = subprocess.run([new, "validate", str(f)], env=venv, capture_output=True, text=True, timeout=60)
        if f.name in KNOWN_BROKEN:
            if p.returncode == 0 or KNOWN_BROKEN[f.name] not in p.stdout + p.stderr:
                bad.append(f"{f.name}: no longer fails as recorded in KNOWN_BROKEN")
        elif p.returncode != 0:
            bad.append(f"{f.name}: {(p.stdout + p.stderr)[-400:]}")
    for b in bad:
        print(b)
    check(len(dags) >= 40 and not bad, f"dagu {PINNED} validates {len(dags) - len(KNOWN_BROKEN)} of {len(dags)} DAGs; {sorted(KNOWN_BROKEN)} fails as deployed")

    rec, hits, log = run_fixture(new)
    print(f"{PINNED}: {rec}")
    want = {"run_failed": True, "ntfy_posts": 1, "mails": 1, "step_log_attached": True}
    check(all(rec[k] == v for k, v in want.items()) and rec["out"].get("envs") == "B=x-y SSH=echo ssh TOKEN=probe-token"
          and rec["out"].get("hard") == "run=set" and "never" not in rec["out"],
          "failed run: env and passthrough resolved, one ntfy post, one mail with the step log")
    if fails:
        print(log)
    check(hits == 0, "Dagu's own mailer sends nothing")
    before, _, blog = run_fixture(old)
    print(f"{BASELINE}: {before}")
    if before["out"] != rec["out"]:
        print(blog)
    check(before["out"] == rec["out"] and before["run_failed"] == rec["run_failed"], f"steps behave as on {BASELINE}")
    for v, exe in ((PINNED, new), (BASELINE, old)):
        crec, _, clog = run_fixture(exe, fixture=CHAIN)
        ok = not crec["run_failed"] and crec["out"].get("order") == "first\nsecond" \
            and crec["out"].get("shellisms") == "a b|dflt|sub|tick|3|$lit||3"
        if not ok:
            print(clog)
        check(ok, f"{v}: steps without type or depends run in file order, shell syntax left to the shell: {crec['out']}")
    mrec, _, _ = run_fixture(new, fixture=CHAIN, drop_chain=True)
    check(mrec["out"].get("order") != "first\nsecond", "mutant without base `type: chain` is red (steps run in parallel)")
    _, mhits, _ = run_fixture(new, restore_error_mail=True)
    check(mhits > 0, "mutant error_mail restored is red (Dagu would mail a second copy)")

    ok = {BUILD["domain"]: 200, BUILD["dns"]: 200, "127.0.0.1": 200, "evil.example.org": 400, "root": 200, "bridge_start": 200}
    res = serve(new)
    check(res == ok, f"server answers the declared Host names only, and ntfy-bridge's start: {res}")
    res = serve(new, drop_allowed=True)
    check(res[BUILD["domain"]] == 400, "mutant without DAGU_ALLOWED_HOSTS is red (the edge name is refused)")

print("FAILED" if fails else "PASS")
sys.exit(1 if fails else 0)
