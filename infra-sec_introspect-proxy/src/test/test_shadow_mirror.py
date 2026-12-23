"""#1872/#1877: SHADOW_MIRROR_URL replays each /auth decision to the Go port and compares, log only.
Off by default; never changes the live answer; counts match/mismatch; never logs a token."""
import http.server
import json
import logging
import os
import subprocess
import sys
import threading
import time

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "code"))
os.environ.setdefault("TOKENS_VERIFY_URL", "http://engine.invalid/v1/verify")
os.environ.setdefault("TOKENS_VERIFY_SECRET", "s")
import main  # noqa: E402

SECRET_TOKEN = "Bearer notajwt_supersecretvalue123"


class FakeGo:
    def __init__(self):
        self.status, self.body, self.hdrs, self.seen = 401, b"Invalid token", {}, []
        self.methods = []
        outer = self

        class H(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                outer.seen.append(dict(self.headers))
                self.send_response(outer.status)
                for k, v in outer.hdrs.items():
                    self.send_header(k, v)
                self.send_header("Content-Length", str(len(outer.body)))
                self.end_headers()
                self.wfile.write(outer.body)

            def do_HEAD(self):
                outer.methods.append("HEAD")
                self.send_response(outer.status)
                self.send_header("Content-Length", str(len(outer.body)))
                self.end_headers()

            def _other(self):
                outer.methods.append(self.command)
                self.do_GET()

            do_POST = do_PUT = do_PATCH = do_DELETE = do_OPTIONS = _other

            def log_message(self, *a):
                pass

        self.srv = http.server.HTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.url = "http://127.0.0.1:%d" % self.srv.server_port


@pytest.fixture()
def go(monkeypatch):
    f = FakeGo()
    monkeypatch.setattr(main, "SHADOW_MIRROR_URL", f.url)
    for k in main._shadow_stats:
        main._shadow_stats[k] = 0
    yield f
    f.srv.shutdown()


def _call(tok=SECRET_TOKEN):
    return main.app.test_client().get("/auth", headers={"Authorization": tok})


def _wait(key, n=1):
    for _ in range(100):
        if main._shadow_stats[key] >= n:
            return
        time.sleep(0.05)
    raise AssertionError(main._shadow_stats)


def test_off_by_default_is_inert(monkeypatch):
    monkeypatch.setattr(main, "SHADOW_MIRROR_URL", "")
    assert _call().status_code == 401
    assert sum(main._shadow_stats[k] for k in ("match", "mismatch", "dropped", "mirror_error")) == 0


def test_match_is_counted_and_headers_replayed(go):
    r = _call()
    assert r.status_code == 401 and r.get_data() == b"Invalid token"
    _wait("match")
    assert go.seen[0]["Authorization"] == SECRET_TOKEN
    assert main._shadow_stats["mismatch"] == 0


@pytest.mark.parametrize("method", ["POST", "PUT", "PATCH", "DELETE", "HEAD"])
def test_method_is_replayed_as_received(go, method):
    """Replaying everything as GET counted the flask OPTIONS/405 answers as mismatches (#1872)."""
    main.app.test_client().open("/auth", method=method, headers={"Authorization": SECRET_TOKEN})
    _wait("match")
    assert method in go.methods and main._shadow_stats["mismatch"] == 0


def test_status_mismatch_is_counted_and_live_answer_unchanged(go, caplog):
    go.status = 200
    with caplog.at_level(logging.ERROR):
        r = _call()
        _wait("mismatch")
    assert r.status_code == 401
    assert "shadow-mirror MISMATCH" in caplog.text
    assert "supersecretvalue123" not in caplog.text


def test_body_mismatch_detected(go):
    go.body = b"Token expired"
    _call()
    _wait("mismatch")


def test_identity_header_mismatch_detected(go):
    go.hdrs = {"X-Auth-User": "someone"}
    _call()
    _wait("mismatch")


def test_dead_mirror_never_breaks_live_path(monkeypatch):
    monkeypatch.setattr(main, "SHADOW_MIRROR_URL", "http://127.0.0.1:9")
    for k in main._shadow_stats:
        main._shadow_stats[k] = 0
    assert _call().status_code == 401
    _wait("mirror_error")


def test_stats_endpoint(go):
    r = main.app.test_client().get("/shadow-stats")
    assert r.status_code == 200 and r.get_json()["enabled"] is True


_RESTART_SCRIPT = """
import json, sys
sys.path.insert(0, sys.argv[1])
import main
for name in sys.argv[2:]:
    main._shadow_bump(name)
print(json.dumps(main.app.test_client().get("/shadow-stats").get_json()))
"""


def test_counters_survive_a_restart(tmp_path):
    """Each run is its own process, as after a container restart: the 7-clean-day history must carry over."""
    state = tmp_path / "shadow-stats.json"

    def run(*bumps):
        env = dict(os.environ, SHADOW_STATS_FILE=str(state))
        out = subprocess.run([sys.executable, "-c", _RESTART_SCRIPT, os.path.dirname(main.__file__), *bumps],
                             env=env, check=True, capture_output=True, text=True).stdout
        return json.loads(out.strip().splitlines()[-1])

    first = run("match", "match", "mismatch", "dropped", "mirror_error")
    state.write_text(json.dumps(dict(json.loads(state.read_text()), since="2026-01-01T00:00:00Z")))
    second = run("match")
    assert {k: second[k] for k in ("match", "mismatch", "dropped", "mirror_error")} == {"match": 3, "mismatch": 1, "dropped": 1, "mirror_error": 1}
    assert second["since"] == "2026-01-01T00:00:00Z"
    assert second["last_mismatch_at"] == first["last_mismatch_at"] != ""


def test_unwritable_stats_file_never_breaks_live_path(go, monkeypatch, tmp_path):
    monkeypatch.setattr(main, "SHADOW_STATS_FILE", str(tmp_path / "missing" / "s.json"))
    assert _call().status_code == 401
    _wait("match")
