"""Guard (#2133): the embeddings service is DECLARED on-demand and the wiring matches the declaration.

check(svc_dir) returns the list of violations (empty = green). The tests run it on the real tree (must be green) and on a copy
with one mutation each (every one must go red), so the guard is proven able to fail. Reads files only: build.json, src/compose.nix,
src/code/front.py and, once CI has rendered it, dist/compose/docker-compose.yml.
"""
import json
import os
import re
import shutil
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SVC = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
sys.path.insert(0, os.path.join(HERE, ".."))
import front  # noqa: E402


def _read(svc, rel):
    with open(os.path.join(svc, rel)) as f:
        return f.read()


def check(svc):
    bad = []
    b = json.loads(_read(svc, "build.json"))
    od = (b.get("runtime") or {}).get("on_demand") or {}
    if b.get("on_demand") is not True:
        bad.append("build.json: top-level on_demand must be true (the declared flag health reads)")
    c = b.get("containers") or {}
    if (c.get("app") or {}).get("on_demand") is not True:
        bad.append("build.json: containers.app.on_demand must be true (the model container is stopped by design)")
    if (c.get("front") or {}).get("on_demand"):
        bad.append("build.json: containers.front must NOT be on_demand (the front is the always-on door)")
    if od.get("mode") != "wake_on_request":
        bad.append("runtime.on_demand.mode must be wake_on_request")
    idle, wake = od.get("idle_timeout_s"), od.get("wake_timeout_s")
    if not isinstance(idle, int) or not 60 <= idle <= 7200:
        bad.append("runtime.on_demand.idle_timeout_s must be an int in [60, 7200]")
    if not isinstance(wake, int) or not 120 <= wake <= 900:
        bad.append("runtime.on_demand.wake_timeout_s must be an int in [120, 900] (model load must fit inside a held request)")
    if od.get("backend_bind") not in ("127.0.0.1", "::1"):
        bad.append("runtime.on_demand.backend_bind must be loopback (the mesh address belongs to the front)")
    if od.get("backend_port") == (b.get("ports") or {}).get("app") or not isinstance(od.get("backend_port"), int):
        bad.append("runtime.on_demand.backend_port must be an int different from ports.app")
    if od.get("backend_container") != (c.get("app") or {}).get("container_name"):
        bad.append("runtime.on_demand.backend_container must be containers.app.container_name")
    if od.get("front_container") != (c.get("front") or {}).get("container_name"):
        bad.append("runtime.on_demand.front_container must be containers.front.container_name")
    if od.get("state_label") != front.STATE_STOPPED:
        bad.append("runtime.on_demand.state_label must equal front.STATE_STOPPED (health channels read this label)")
    if "/var/run/docker.sock:/var/run/docker.sock" not in (c.get("front") or {}).get("volumes", []):
        bad.append("containers.front.volumes must mount the docker socket (the front starts and stops the backend)")
    if "embeddings_api_hf:/root/.cache/huggingface" not in (c.get("app") or {}).get("volumes", []):
        bad.append("containers.app.volumes must keep the model volume (no re-download on each start)")
    for ep in od.get("proxied_endpoints", []):
        if front.needs_wake(*ep.split(" ", 1)) is not True:
            bad.append("endpoint %s must wake the backend" % ep)
    for ep in od.get("front_endpoints", []):
        if front.needs_wake(*ep.split(" ", 1)) is not False:
            bad.append("endpoint %s must be answered by the front without waking the backend" % ep)
    for need in ("POST /embeddings", "POST /rerank", "POST /pdf", "GET /models"):
        if need not in od.get("proxied_endpoints", []):
            bad.append("proxied_endpoints lost %s (NEVER SIMPLIFY: every endpoint stays)" % need)
    for need in ("GET /health", "GET /ready", "POST /wake"):
        if need not in od.get("front_endpoints", []):
            bad.append("front_endpoints lost %s" % need)

    nix = _read(svc, "src/compose.nix")
    if "embeddings-front" not in nix or '"front.py"' not in nix:
        bad.append("compose.nix: the embeddings-front service running front.py is missing")
    if '"--host" backendBind "--port" backendPort' not in nix:
        bad.append("compose.nix: the model container must listen on the declared loopback backend address, not the mesh port")
    if "IDLE_TIMEOUT_S" not in nix or "od.idle_timeout_s" not in nix or "od.wake_timeout_s" not in nix:
        bad.append("compose.nix: idle and wake timeouts must be rendered from runtime.on_demand")
    if re.search(r'restart\s*=\s*"no"', nix):
        bad.append("compose.nix: restart policy must not be no")
    if "buildJson.containers.front.volumes" not in nix:
        bad.append("compose.nix: the front's volumes must come from build.json")

    src = _read(svc, "src/code/front.py")
    m = re.search(r"NO_WAKE_PATHS = \{([^}]*)\}", src)
    paths = set(re.findall(r'"([^"]+)"', m.group(1))) if m else set()
    if paths != {"/health", "/ready", "/wake"}:
        bad.append("front.py: NO_WAKE_PATHS must be exactly /health /ready /wake (a probe must never wake the model)")
    calls = set(re.findall(r'self\._call\("(\w+)", "(/containers/%s[^"]*)"', src))
    if {m for m, _ in calls} != {"GET", "POST"} or len(calls) != 3:
        bad.append("front.py: DockerSocket may make exactly inspect, start, stop of the one container (found %r)" % sorted(calls))
    if "should_stop(" not in src or "inflight == 0" not in src:
        bad.append("front.py: the idle rule must require no request in flight")

    dist = os.path.join(svc, "dist", "compose", "docker-compose.yml")
    if os.path.exists(dist):
        d = _read(svc, "dist/compose/docker-compose.yml")
        if "embeddings-front" in d:  # rendered by CI after the source push: once it carries the front it must match
            j = json.loads(d[d.index("{"):])
            s = j["services"]
            cmd = s["embeddings-api"]["command"]
            if cmd[cmd.index("--host") + 1] != od.get("backend_bind") or cmd[cmd.index("--port") + 1] != str(od.get("backend_port")):
                bad.append("dist compose: model container must listen on the declared loopback backend address")
            env = s["embeddings-front"]["environment"]
            if env.get("IDLE_TIMEOUT_S") != str(idle) or env.get("PORT") != str((b.get("ports") or {}).get("app")):
                bad.append("dist compose: front environment differs from build.json")
            if not any("docker.sock" in v for v in s["embeddings-front"].get("volumes", [])):
                bad.append("dist compose: front lost the docker socket mount")
            if "embeddings_api_hf:/root/.cache/huggingface" not in s["embeddings-api"].get("volumes", []):
                bad.append("dist compose: model volume mount lost")
    return bad


class Real(unittest.TestCase):
    def test_declared_on_demand_and_wired(self):
        self.assertEqual(check(SVC), [])


class Mutations(unittest.TestCase):
    """Each mutation breaks one property the guard owns; the guard must report it."""

    def mutate(self, rel, fn):
        tmp = tempfile.mkdtemp()
        try:
            for r in ("build.json", "src/compose.nix", "src/code/front.py"):
                os.makedirs(os.path.dirname(os.path.join(tmp, r)), exist_ok=True)
                shutil.copy(os.path.join(SVC, r), os.path.join(tmp, r))
            p = os.path.join(tmp, rel)
            with open(p) as f:
                s = f.read()
            t = fn(s)
            self.assertNotEqual(s, t, "mutation changed nothing")
            with open(p, "w") as f:
                f.write(t)
            return check(tmp)
        finally:
            shutil.rmtree(tmp)

    def red(self, rel, fn, needle):
        bad = self.mutate(rel, fn)
        self.assertTrue(any(needle in x for x in bad), "guard stayed green for %s: %r" % (needle, bad))

    def test_flag_off(self):
        self.red("build.json", lambda s: s.replace('"on_demand": true,\n  "ports"', '"on_demand": false,\n  "ports"'), "top-level on_demand")

    def test_backend_not_flagged(self):
        self.red("build.json", lambda s: s.replace('      "on_demand": true,\n      "container_name"', '      "container_name"'), "containers.app.on_demand")

    def test_backend_on_mesh(self):
        self.red("build.json", lambda s: s.replace('"backend_bind": "127.0.0.1"', '"backend_bind": "0.0.0.0"'), "loopback")

    def test_backend_port_clash(self):
        self.red("build.json", lambda s: s.replace('"backend_port": 7998', '"backend_port": 7997'), "backend_port")

    def test_no_idle_stop(self):
        self.red("build.json", lambda s: s.replace('"idle_timeout_s": 900', '"idle_timeout_s": 0'), "idle_timeout_s")

    def test_wake_timeout_too_short(self):
        self.red("build.json", lambda s: s.replace('"wake_timeout_s": 420', '"wake_timeout_s": 5'), "wake_timeout_s")

    def test_label_drift(self):
        self.red("build.json", lambda s: s.replace('"state_label": "stopped (on-demand)"', '"state_label": "down"'), "state_label")

    def test_endpoint_dropped(self):
        self.red("build.json", lambda s: s.replace('"POST /rerank", ', ''), "POST /rerank")

    def test_volume_dropped(self):
        self.red("build.json", lambda s: s.replace('"embeddings_api_hf:/root/.cache/huggingface"', '"x:/y"'), "model volume")

    def test_docker_socket_dropped(self):
        self.red("build.json", lambda s: s.replace('"/var/run/docker.sock:/var/run/docker.sock"', '"/x:/y"'), "docker socket")

    def test_compose_front_removed(self):
        self.red("src/compose.nix", lambda s: s.replace("embeddings-front", "embeddings-other"), "embeddings-front")

    def test_compose_backend_on_mesh_port(self):
        self.red("src/compose.nix", lambda s: s.replace('"--host" backendBind "--port" backendPort', '"--host" bind "--port" port'), "loopback backend")

    def test_compose_timeouts_hardcoded(self):
        self.red("src/compose.nix", lambda s: s.replace("toString od.idle_timeout_s", '"900"'), "idle and wake")

    def test_health_would_wake(self):
        self.red("src/code/front.py", lambda s: s.replace('NO_WAKE_PATHS = {"/health", "/ready", "/wake"}', 'NO_WAKE_PATHS = {"/ready", "/wake"}'), "NO_WAKE_PATHS")

    def test_docker_surface_widened(self):
        self.red("src/code/front.py", lambda s: s.replace('async def start(self):', 'async def kill(self):\n        await self._call("POST", "/containers/%s/kill" % self.container)\n\n    async def start(self):'), "DockerSocket")

    def test_idle_ignores_inflight(self):
        self.red("src/code/front.py", lambda s: s.replace("inflight == 0", "True"), "in flight")


if __name__ == "__main__":
    unittest.main()
