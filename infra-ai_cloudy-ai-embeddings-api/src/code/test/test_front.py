"""Unit tests for the on-demand front (#2133): idle rule, wake logic, health state, and a real-socket wake/proxy/idle round trip."""
import asyncio
import json
import unittest

import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import front  # noqa: E402


class FakeDocker:
    def __init__(self, running=False, start_effect=None):
        self.is_running, self.starts, self.stops, self.start_effect = running, 0, 0, start_effect

    async def running(self):
        return self.is_running

    async def start(self):
        self.starts += 1
        self.is_running = True
        if self.start_effect:
            self.start_effect()

    async def stop(self, grace=30):
        self.stops += 1
        self.is_running = False


class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t

    async def sleep(self, s):
        self.t += s
        await asyncio.sleep(0)


def run(coro):
    return asyncio.new_event_loop().run_until_complete(coro)


class IdleRule(unittest.TestCase):
    def test_stops_only_when_running_quiet_and_idle(self):
        self.assertTrue(front.should_stop(True, 0, 0, 900, 900))
        self.assertFalse(front.should_stop(True, 0, 0, 899, 900))      # not idle long enough
        self.assertFalse(front.should_stop(True, 1, 0, 9999, 900))     # a request is in flight
        self.assertFalse(front.should_stop(False, 0, 0, 9999, 900))    # nothing to stop


class State(unittest.TestCase):
    def test_labels(self):
        self.assertEqual(front.classify(False, False, False, False), "stopped (on-demand)")
        self.assertEqual(front.classify(True, False, False, False), "starting")
        self.assertEqual(front.classify(False, False, True, False), "starting")
        self.assertEqual(front.classify(True, True, False, False), "running")
        self.assertEqual(front.classify(True, True, False, True), "stopping")

    def test_stopped_is_not_an_error_state(self):
        c = Clock()
        ctl = front.Controller(FakeDocker(False), lambda p: _const(None), 900, 60, clock=c, sleep=c.sleep)
        state, running, ready = run(ctl.state())
        doc = front.health_doc(ctl, state, running, ready)
        self.assertEqual(doc["status"], "ok")
        self.assertEqual(doc["state"], "stopped (on-demand)")
        self.assertTrue(doc["on_demand"])
        self.assertFalse(doc["backend_running"])


async def _const(v):
    return v


class Wake(unittest.TestCase):
    def make(self, ready_after, timeout=60, running=False):
        c = Clock()
        d = FakeDocker(running)
        started = {}

        async def probe(path):
            if not d.is_running:
                return None
            started.setdefault("t", c.t)
            return 200 if c.t - started["t"] >= ready_after else 503
        return c, d, front.Controller(d, probe, 900, timeout, poll_s=1.0, clock=c, sleep=c.sleep)

    def test_wake_starts_waits_and_records_cold_start(self):
        c, d, ctl = self.make(ready_after=40)
        took = run(ctl.ensure_ready("/embeddings"))
        self.assertEqual(d.starts, 1)
        self.assertGreaterEqual(took, 40)
        self.assertEqual(ctl.last_wake_seconds, round(took, 1))

    def test_already_ready_does_not_start(self):
        c, d, ctl = self.make(ready_after=0, running=True)
        run(ctl.ensure_ready("/embeddings"))
        self.assertEqual(d.starts, 0)

    def test_concurrent_requests_share_one_start(self):
        c, d, ctl = self.make(ready_after=10)

        async def go():
            await asyncio.gather(*[ctl.ensure_ready("/embeddings") for _ in range(5)])
        run(go())
        self.assertEqual(d.starts, 1)

    def test_timeout_raises(self):
        c, d, ctl = self.make(ready_after=10_000, timeout=20)
        with self.assertRaises(TimeoutError):
            run(ctl.ensure_ready("/embeddings"))
        self.assertIn("not ready", ctl.last_error)
        self.assertFalse(ctl.waking)

    def test_backend_stopped_while_waiting_is_started_again(self):
        # oci-apps 2026-12-23 05:49Z: a request found the backend running but not ready (a redeploy recreating it), the
        # container then stopped, and the front polled it for the whole 420 s wake_timeout without starting it.
        c, d, ctl = self.make(ready_after=30, timeout=420, running=True)
        polls = {"n": 0}
        inner = ctl.probe

        async def probe(path):
            polls["n"] += 1
            if polls["n"] == 3:
                d.is_running = False  # stopped under the waiting request
            return await inner(path)
        ctl.probe = probe
        took = run(ctl.ensure_ready("/embeddings"))
        self.assertEqual(d.starts, 1)
        self.assertTrue(d.is_running)
        self.assertLess(took, 60)
        self.assertEqual(ctl.wakes, 1)
        self.assertIsNone(ctl.last_error)

    def test_pdf_waits_for_liveness_not_models(self):
        c = Clock()
        d = FakeDocker(False)
        seen = []

        async def probe(path):
            seen.append(path)
            return 200 if d.is_running else None
        ctl = front.Controller(d, probe, 900, 60, clock=c, sleep=c.sleep)
        run(ctl.ensure_ready("/pdf"))
        self.assertIn("/health", seen)
        self.assertNotIn("/ready", seen)

    def test_routing_table(self):
        for p in ("/health", "/ready", "/wake"):
            self.assertFalse(front.needs_wake("GET", p))
        for p in ("/embeddings", "/rerank", "/models", "/pdf"):
            self.assertTrue(front.needs_wake("POST", p))
        for p in ("/", "/favicon.ico", "/robots.txt", "/docs"):
            self.assertFalse(front.needs_wake("GET", p), p)


class Idle(unittest.TestCase):
    def make(self):
        c = Clock()
        d = FakeDocker(True)

        async def probe(path):
            return 200
        return c, d, front.Controller(d, probe, 900, 60, clock=c, sleep=c.sleep)

    def test_not_stopped_before_idle_timeout(self):
        c, d, ctl = self.make()
        c.t += 899
        self.assertFalse(run(ctl.idle_check()))
        self.assertEqual(d.stops, 0)

    def test_stopped_after_idle_timeout(self):
        c, d, ctl = self.make()
        c.t += 901
        self.assertTrue(run(ctl.idle_check()))
        self.assertEqual((d.stops, ctl.idle_stops), (1, 1))

    def test_activity_resets_timer(self):
        c, d, ctl = self.make()
        c.t += 800
        ctl.touch()
        c.t += 800
        self.assertFalse(run(ctl.idle_check()))

    def test_inflight_blocks_stop(self):
        c, d, ctl = self.make()
        ctl.inflight = 1
        c.t += 5000
        self.assertFalse(run(ctl.idle_check()))


class Wire(unittest.TestCase):
    def test_head_rewrite_forces_close_and_keeps_headers(self):
        raw = b"POST /embeddings?x=1 HTTP/1.1\r\nHost: a\r\nConnection: keep-alive\r\nContent-Length: 2\r\n\r\n"
        m, path, v, h, target = front.parse_head(raw.split(b"\r\n\r\n")[0])
        self.assertEqual((m, path, target), ("POST", "/embeddings", "/embeddings?x=1"))
        out = front.rewrite_head(m, target, v, h).decode()
        self.assertIn("Content-Length: 2", out)
        self.assertIn("Connection: close", out)
        self.assertNotIn("keep-alive", out)

    def test_docker_name_is_validated(self):
        with self.assertRaises(ValueError):
            front.DockerSocket("a/../b")

    def test_dechunk(self):
        self.assertEqual(front._dechunk(b"3\r\nabc\r\n2\r\nde\r\n0\r\n\r\n"), b"abcde")


class RoundTrip(unittest.TestCase):
    """Real sockets: a stopped fake backend is woken by a request, the request is proxied, the idle tick stops it again."""

    def test_wake_proxy_idle(self):
        async def go():
            c = Clock()
            import socket
            tmp = socket.socket()
            tmp.bind(("127.0.0.1", 0))
            bport = tmp.getsockname()[1]
            tmp.close()
            backend = {"srv": None}

            async def backend_conn(r, w):
                head = await r.readuntil(b"\r\n\r\n")
                path = head.split(b" ")[1]
                if path == b"/ready":
                    body = b'{"ready":true}'
                else:
                    cl = [int(x.split(b":")[1]) for x in head.split(b"\r\n") if x.lower().startswith(b"content-length")]
                    got = await r.readexactly(cl[0]) if cl else b""
                    body = b'{"echo":"' + got + b'","close":' + (b"true" if b"Connection: close" in head else b"false") + b"}"
                w.write(b"HTTP/1.1 200 OK\r\nContent-Length: %d\r\nConnection: close\r\n\r\n" % len(body) + body)
                await w.drain()
                w.close()

            class D(FakeDocker):
                async def start(self):
                    await super().start()
                    backend["srv"] = await asyncio.start_server(backend_conn, "127.0.0.1", bport)

                async def stop(self, grace=30):
                    await super().stop(grace)
                    backend["srv"].close()

            d = D(False)

            async def probe(path):
                if not d.is_running or backend["srv"] is None:
                    return None
                return await front.http_status("127.0.0.1", bport, path)

            ctl = front.Controller(d, probe, 900, 30, poll_s=0.01, clock=c, sleep=lambda s: asyncio.sleep(0.01))

            async def conn(r, w):
                await front.handle(ctl, ("127.0.0.1", bport), r, w)
            srv = await asyncio.start_server(conn, "127.0.0.1", 0)
            port = srv.sockets[0].getsockname()[1]

            async def req(raw):
                r, w = await asyncio.open_connection("127.0.0.1", port)
                w.write(raw)
                await w.drain()
                data = await r.read()
                w.close()
                return data

            health = await req(b"GET /health HTTP/1.1\r\nHost: x\r\n\r\n")
            doc = json.loads(health.split(b"\r\n\r\n", 1)[1])
            self.assertEqual(doc["state"], "stopped (on-demand)")
            self.assertEqual(d.starts, 0)  # /health never wakes

            await req(b"GET /health HTTP/1.1\r\nHost: x\r\n\r\n")
            self.assertEqual(ctl.inflight, 0)  # a probe is not in-flight work
            before = ctl.last_activity
            c.t += 500
            await req(b"GET /health HTTP/1.1\r\nHost: x\r\n\r\n")
            self.assertEqual(ctl.last_activity, before)  # and does not reset the idle clock
            payload = b'{"input":["hi"]}'
            resp = await req(b"POST /embeddings HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\nContent-Length: %d\r\n\r\n" % len(payload) + payload)
            self.assertTrue(resp.startswith(b"HTTP/1.1 200"))
            self.assertIn(b"input", resp)  # the body reached the backend through the pipe
            self.assertIn(b'"close":true', resp)
            self.assertEqual(d.starts, 1)

            c.t += 901
            self.assertTrue(await ctl.idle_check())
            self.assertFalse(d.is_running)
            doc = json.loads((await req(b"GET /health HTTP/1.1\r\nHost: x\r\n\r\n")).split(b"\r\n\r\n", 1)[1])
            self.assertEqual(doc["state"], "stopped (on-demand)")
            srv.close()
        run(go())


if __name__ == "__main__":
    unittest.main()
