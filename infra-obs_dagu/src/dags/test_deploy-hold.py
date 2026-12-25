#!/usr/bin/env python3
"""#2365: lib/deploy-hold.sh, what a redeploy of the Dagu container does with the DAG runs in flight, proven against the
Dagu release the Dockerfile pins (downloaded here; runs in CI) with the real base config:
  - the hold waits while a run is in flight, and only up to its bound;
  - a run still live at the bound is stopped, recorded "interrupted by deploy", listed in the ledger, and nothing is
    posted to ci_dagu;
  - a run of a DAG labelled `idempotent` is started once more, and an interrupted re-run is not started again;
  - a run left "running" by an earlier container is not waited for;
  - #2381 such a run (server and run killed outright) is recorded "interrupted by deploy" by `sweep` before the server
    starts, with no ci_dagu post; a live run is not touched; the container starts with the sweep;
  - #2425 the sweep reads a status log that ends in a change record;
  - a real failure still posts to ci_dagu.
Every rule is red under a mutant of the script.
Run: python3 src/dags/test_deploy-hold.py   (exit 0 = pass)"""
import io, json, os, pathlib, platform, re, signal, socket, subprocess, sys, tarfile, tempfile, threading, time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SVC = pathlib.Path(__file__).resolve().parents[2]
PINNED = re.search(r"releases/download/v([0-9.]+)/dagu_\1_linux", (SVC / "src/code/Dockerfile").read_text()).group(1)
BASE = (SVC / "src/templates/base.yaml.tpl").read_text()
SCRIPT = (SVC / "src/dags/lib/deploy-hold.sh").read_text()
BUILD = json.loads((SVC / "build.json").read_text())
fails = []


def check(ok, what):
    print(("ok   " if ok else "FAIL ") + what, flush=True)
    if not ok:
        fails.append(what)


def fetch(into):
    arch = {"x86_64": "amd64", "aarch64": "arm64"}[platform.machine()]
    url = f"https://github.com/dagucloud/dagu/releases/download/v{PINNED}/dagu_{PINNED}_linux_{arch}.tar.gz"
    with urllib.request.urlopen(url, timeout=120) as r:
        data = r.read()
    with tarfile.open(fileobj=io.BytesIO(data)) as t:
        (into / "dagu").write_bytes(t.extractfile("dagu").read())
    (into / "dagu").chmod(0o755)
    return str(into / "dagu")


posts = []
# a run the API lists as running that no process carries (left behind by an earlier container)
ZOMBIE = {"dagRuns": [{"name": "quick", "dagRunId": "zombie-1", "status": 1, "process": None}]}


class Stub(BaseHTTPRequestHandler):
    """ntfy (POST /ci_dagu) and a Dagu API that only knows the zombie run."""

    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        posts.append((self.path, self.headers.get("Title", "")))
        self.send_response(200)
        self.end_headers()

    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(json.dumps(ZOMBIE).encode())

    def log_message(self, *a):
        pass


LONG = "steps:\n  - name: a\n    command: sleep 300\n"
DAGS = {
    "quick": "steps:\n  - name: a\n    command: sleep 8\n",
    "long": LONG,
    # first run hangs, the next one finishes: the re-run is visible as a success
    "idem": "labels:\n  - idempotent\nsteps:\n  - name: a\n    command: |\n"
            "      if [ -f @OUT@/idem-ran ]; then exit 0; fi\n      touch @OUT@/idem-ran\n      sleep 300\n",
    "idemlong": "labels:\n  - idempotent\n" + LONG,
    "boom": "steps:\n  - name: a\n    command: sleep 2; exit 1\n",
}


class Fleet:
    def __init__(self, dagu, stub_port, script):
        self.tmp = tempfile.TemporaryDirectory()
        t = self.t = pathlib.Path(self.tmp.name)
        for d in ("home", "dags/lib", "out", "state", "runs"):
            (t / d).mkdir(parents=True)
        (t / "dags/lib/mail-failure.sh").write_text((SVC / "src/dags/lib/mail-failure.sh").read_text())
        (t / "deploy-hold.sh").write_text(script)
        for n, body in DAGS.items():
            (t / f"dags/{n}.yaml").write_text(body.replace("@OUT@", str(t / "out")))
        base = BASE.replace("http://10.0.0.6:8090", f"http://127.0.0.1:{stub_port}") \
            .replace("/var/lib/dagu/dags/lib/", f"{t}/dags/lib/")
        assert str(stub_port) in base, "base.yaml.tpl no longer posts to the declared ntfy address"
        (t / "base.yaml").write_text(base)
        s = socket.socket()
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
        s.close()
        self.api = f"http://127.0.0.1:{port}/api/v1"
        env = {k: v for k, v in os.environ.items() if not k.startswith("DAGU_")}
        env.update({"DAGU_HOME": str(t / "home"), "DAGU_DAGS_DIR": str(t / "dags"), "DAGU_BASE_CONFIG": str(t / "base.yaml"),
                    "DAGU_DAG_RUNS_DIR": str(t / "runs"), "DAGU_HOST": "127.0.0.1", "DAGU_PORT": str(port),
                    "DAGU_AUTH_MODE": "none", "MADDY_NOREPLY_PASSWORD": "probe"})
        self.env = dict(env, DEPLOY_HOLD_STATE=str(t / "state"), DEPLOY_HOLD_STOP_WAIT="40", DEPLOY_HOLD_API_WAIT="30")
        self.log = open(t / "server.log", "w")
        self.dagu, self.server_env = dagu, env
        self.serve()

    def serve(self):
        self.p = subprocess.Popen([self.dagu, "start-all"], env=self.server_env, stdout=self.log, stderr=self.log,
                                  start_new_session=True)
        for _ in range(90):
            try:
                self.get("/dag-runs?limit=1")
                break
            except OSError:
                time.sleep(1)

    def kill_container(self):
        """what `down` leaves behind: the server and every process under it gone at once"""
        parents = {}
        for d in pathlib.Path("/proc").iterdir():
            if d.name.isdigit():
                try:
                    parents[int(d.name)] = int((d / "stat").read_text().rsplit(")", 1)[1].split()[1])
                except OSError:
                    pass
        tree = [self.p.pid]
        for pid in tree:
            tree += [c for c, pp in parents.items() if pp == pid]
        for pid in tree:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        self.p.wait(30)

    def get(self, path):
        with urllib.request.urlopen(self.api + path, timeout=10) as r:
            return json.load(r)

    def start(self, name, run_id):
        req = urllib.request.Request(f"{self.api}/dags/{name}/start", data=json.dumps({"dagRunId": run_id}).encode(),
                                     headers={"Content-Type": "application/json"}, method="POST")
        urllib.request.urlopen(req, timeout=20).read()
        for _ in range(60):
            if self.record(name, run_id).get("status") is not None:
                return
            time.sleep(0.5)
        raise RuntimeError(f"{name} {run_id} never started")

    def record(self, name, run_id):
        files = sorted(self.t.glob(f"runs/{name}/**/*_{run_id}/**/status.jsonl"))
        if not files:
            return {}
        rec = {}
        for line in files[-1].read_text().splitlines():
            change = line.startswith("~")
            try:
                new = json.loads(line[18:] if change else line)
            except ValueError:  # still being written
                continue
            if not change:
                rec = new
                continue
            rec = dict(new["top"], **{k: v for k, v in rec.items() if k == "nodes" or k.startswith("on")})
            for k, v in new["nodes"].items():
                if k.isdigit():
                    rec["nodes"][int(k)] = v
                else:
                    rec[k] = v
        return rec

    def add_change_record(self, name, run_id):
        """end the status log with a change record, as Dagu 2.31 may leave it; CRC-64 ECMA of the line it builds on"""
        f = sorted(self.t.glob(f"runs/{name}/**/*_{run_id}/**/status.jsonl"))[-1]
        data = f.read_bytes()
        data = data[:data.rfind(b"\n") + 1]
        crc = 2 ** 64 - 1
        for byte in data.splitlines()[-1]:
            crc ^= byte
            for _ in range(8):
                crc = (crc >> 1) ^ (0xC96C5795D7870F42 if crc & 1 else 0)
        top = {k: v for k, v in self.record(name, run_id).items() if k != "nodes" and not k.startswith("on")}
        body = json.dumps({"top": top, "nodes": {}}, separators=(",", ":"))
        f.write_bytes(data + f"~{crc ^ (2 ** 64 - 1):016x} {body}\n".encode())

    def status(self, name, run_id):
        return self.get(f"/dag-runs/{name}/{run_id}")["dagRunDetails"]["status"]

    def until(self, name, run_id, statuses, secs=60):
        for _ in range(secs * 2):
            if self.record(name, run_id).get("status") in statuses:
                return True
            time.sleep(0.5)
        return False

    def hold(self, *args):
        p = subprocess.run(["sh", str(self.t / "deploy-hold.sh"), *args], env=self.env, capture_output=True, text=True, timeout=200)
        return p.returncode, p.stdout + p.stderr

    def lines(self, name):
        f = self.t / "state" / name
        return [json.loads(x) for x in f.read_text().splitlines()] if f.exists() else []

    def close(self):
        # stop whatever a mutant left running before the server goes
        try:
            for r in self.get("/dag-runs?status=1")["dagRuns"]:
                req = urllib.request.Request(f"{self.api}/dag-runs/{r['name']}/{r['dagRunId']}/stop", data=b"", method="POST")
                urllib.request.urlopen(req, timeout=10).read()
            time.sleep(3)
        except (OSError, KeyError):
            pass
        os.killpg(self.p.pid, signal.SIGTERM)
        try:
            self.p.wait(30)
        except subprocess.TimeoutExpired:
            os.killpg(self.p.pid, signal.SIGKILL)
        self.tmp.cleanup()


def scenarios(dagu, stub_port, script):
    """-> {rule: bool}"""
    r = {}
    posts.clear()
    f = Fleet(dagu, stub_port, script)
    try:
        f.start("quick", "q1")
        rc, out = f.hold("wait", "120", "1")
        r["waits"] = rc == 0 and f.record("quick", "q1").get("status") == 4 and "waiting" in out

        f.start("long", "l1")
        f.start("idem", "i1")
        f.start("idemlong", "rerun-old")
        t0 = time.time()
        rc, out = f.hold("wait", "4", "1")
        r["bounded"] = rc == 0 and 4 <= time.time() - t0 < 30 and "bound of 4s passed" in out
        if not r["bounded"]:
            print(f"bounded: rc={rc} after {time.time() - t0:.1f}s\n{out[-2000:]}")
        rc, out = f.hold("interrupt")
        print(out)
        time.sleep(3)  # a failure handler would have posted by now
        recs = {k: f.record(n, k) for n, k in (("long", "l1"), ("idem", "i1"), ("idemlong", "rerun-old"))}
        r["recorded"] = all(v.get("status") == 3 and v.get("error") == "interrupted by deploy" for v in recs.values()) \
            and f.status("long", "l1") == 3
        if not r["recorded"]:
            for n, k in (("long", "l1"), ("idem", "i1"), ("idemlong", "rerun-old")):
                v = recs[k]
                print(f"{n} {k}: file status={v.get('status')} error={v.get('error')!r} api status={f.status(n, k)} "
                      f"files={[str(x.relative_to(f.t)) for x in sorted(f.t.glob(f'runs/{n}/**/*_{k}/**/status.jsonl'))]}")
        r["no_post"] = not posts
        ledger = {x["runId"]: x for x in f.lines("interrupted.jsonl")}
        r["ledger"] = set(ledger) == {"l1", "i1", "rerun-old"} and all(x["recordedAs"] == "interrupted by deploy" for x in ledger.values())
        r["marks_idempotent_only"] = [x["dagRunId"] for x in f.lines("rerun.pending")] == ["i1"]
        rc, out = f.hold("rerun")
        print(out)
        r["reruns"] = f.until("idem", "rerun-i1", {4})
        f.hold("rerun")
        time.sleep(3)
        r["reruns_once"] = sum(x["name"] == "idem" for x in f.get("/dag-runs?name=idem")["dagRuns"]) == 2
        r["interrupt_leaves_finished_runs"] = f.record("quick", "q1").get("status") == 4

        posts.clear()
        f.start("boom", "b1")
        f.hold("wait", "60", "1")
        for _ in range(60):
            if posts:
                break
            time.sleep(0.5)
        r["real_failure_posts"] = f.record("boom", "b1").get("status") == 2 and [p for p, _ in posts] == ["/ci_dagu"]

        posts.clear()
        f.start("long", "l2")
        rc, out = f.hold("sweep")
        # the ledger too: the live run's own next write can hide a record the sweep appended
        r["sweep_leaves_live"] = rc == 0 and f.record("long", "l2").get("status") == 1 \
            and "l2" not in [x["runId"] for x in f.lines("interrupted.jsonl")]
        f.kill_container()
        f.add_change_record("long", "l2")
        left = f.record("long", "l2").get("status")
        rc, out = f.hold("sweep")
        print(out)
        rec = f.record("long", "l2")
        f.serve()
        time.sleep(8)  # a failure handler would have posted by now
        r["sweeps_stale"] = left == 1 and rc == 0 and rec.get("status") == 3 and rec.get("error") == "interrupted by deploy" \
            and f.status("long", "l2") == 3 and not any(x.get("status") == 1 for x in rec.get("nodes", [])) \
            and not posts and "l2" in [x["runId"] for x in f.lines("interrupted.jsonl")]
        if not r["sweeps_stale"]:
            print(f"left={left} rc={rc} record={rec.get('status')} {rec.get('error')!r} posts={posts}")

        f.env["DEPLOY_HOLD_API"] = f"http://127.0.0.1:{stub_port}"
        rc, out = f.hold("wait", "4", "1")
        r["ignores_stale"] = "no DAG run in flight" in out
    finally:
        f.close()
    return r


def mutate(old, new):
    assert SCRIPT.count(old) == 1, f"mutant anchor gone: {old!r}"
    return SCRIPT.replace(old, new)


MUTANTS = {
    "no wait": (mutate("_deadline=$(( $(date +%s) + $1 + 1 ))", "return 0"), "waits"),
    "no bound": (mutate('if [ "$_left" -le 0 ]; then', 'if [ "$_left" -le -30 ]; then'), "bounded"),
    "runs not stopped": (mutate('curl -sf -m 30 -X POST "$API/dag-runs/$_dag/$_id/stop" >/dev/null 2>&1 ||', "false ||"), "recorded"),
    "every run re-run": (mutate("index($l)' >/dev/null && _again=true", "true' >/dev/null && _again=true"), "marks_idempotent_only"),
    "re-run of a re-run": (mutate("rerun-*) ;;", "never-*) ;;"), "marks_idempotent_only"),
    "stale run not recorded": (mutate("""        printf '%s\\n' "$_new" >> "$_f"\n        jq -cn""", "        jq -cn"), "sweeps_stale"),
    "change record read as the record": (mutate("$c.top + ", "$c + "), "sweeps_stale"),
    "sweep takes live runs": (mutate('is_live "$_id" "$_pid" && continue', ':'), "sweep_leaves_live"),
    "no liveness check": (mutate('is_live "$(printf', 'true "$(printf'), "ignores_stale"),
}

hold = BUILD["deploy"]["run_hold"]
check(hold["container"] == BUILD["containers"]["app"]["container_name"] and hold["max_wait_seconds"] == 1800
      and (SVC / "src/dags" / hold["script"].removeprefix("/var/lib/dagu/dags/")).is_file(),
      "build.json declares the hold: the dagu container, the script that exists, a 30 minute bound")

ENTRY = 'entrypoint = [ "sh" "-c" "sh /var/lib/dagu/dags/lib/deploy-hold.sh sweep; exec dagu start-all" ];'
check(ENTRY in (SVC / "src/compose.nix").read_text(), "compose.nix starts the server only after the sweep")

stub = ThreadingHTTPServer(("127.0.0.1", 0), Stub)
threading.Thread(target=stub.serve_forever, daemon=True).start()
with tempfile.TemporaryDirectory() as tmp:
    dagu = fetch(pathlib.Path(tmp))
    for k, v in scenarios(dagu, stub.server_port, SCRIPT).items():
        check(v, k)
    for name, (script, rule) in MUTANTS.items():
        try:
            red = not scenarios(dagu, stub.server_port, script)[rule]
        except Exception as e:  # a mutant may break the run outright: that is red too
            print(f"mutant raised: {e}")
            red = True
        check(red, f"mutant '{name}' is red ({rule})")

print("FAILED" if fails else "PASS")
sys.exit(1 if fails else 0)
