"""#2460 waker: the stop rule, the image rule, probes, and the proxy end to end against a fake Docker."""
import asyncio
import os
import socket
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import waker  # noqa: E402

UP = {"running": True, "exit": 0}


def down(code=0):
    return {"running": False, "exit": code}


class Rules(unittest.TestCase):
    def test_state(self):
        self.assertEqual(waker.state_of(["a", "b"], {"a": UP, "b": UP}), "running")
        for found in ({"a": down(0)}, {"a": down(143)}, {"a": down(137)}, {}):
            self.assertEqual(waker.state_of(["a"], found), "idle", found)
        self.assertEqual(waker.state_of(["a"], {"a": down(1)}), "error")
        self.assertEqual(waker.state_of(["a"], {"a": down(1)}, ours=True), "idle")

    def test_a_stopped_idle_service_is_never_listed_as_down_and_a_crashed_one_is(self):
        targets = [{"name": "s", "containers": ["a"]}, {"name": "c", "containers": ["b"]}]
        self.assertEqual(waker.idle_containers(targets, {"s": "idle", "c": "error"}), ["a"])
        self.assertEqual(waker.idle_containers(targets, {"s": "starting", "c": "running"}), ["a"])

    def test_due(self):
        now = 100000
        self.assertTrue(waker.due(now, "running", now - 1801, 0, 30, 0))
        self.assertFalse(waker.due(now, "running", now - 1799, 0, 30, 0))
        self.assertFalse(waker.due(now, "running", now - 9000, now - 60, 30, 0), "just deployed")
        self.assertFalse(waker.due(now, "running", now - 9000, 0, 30, 95.0), "busy")
        self.assertFalse(waker.due(now, "idle", now - 9000, 0, 30, 0))

    def test_an_image_another_container_uses_is_never_removed(self):
        self.assertEqual(waker.removable_images(["img1", "img2"], ["img2", "img3"]), ["img1"])
        self.assertEqual(waker.removable_images(["img2"], ["img2"]), [])

    def test_probes(self):
        def req(path, ua="curl/8", method="GET", **h):
            return (method, path, dict(h, **({"user-agent": ua} if ua else {})))
        self.assertTrue(waker.is_probe(req("/health", "node"), ["/health"]))
        self.assertTrue(waker.is_probe(req("/anything", "c3-health-probe"), ["/health"]))
        self.assertTrue(waker.is_probe(req("/", "curl/8"), ["/"]))
        self.assertFalse(waker.is_probe(req("/", "Mozilla/5.0"), ["/"]))
        self.assertFalse(waker.is_probe(req("/v1/chat", "node"), ["/health"]))
        self.assertFalse(waker.is_probe(req("/health", method="POST"), ["/health"]))
        self.assertTrue(waker.is_browser(("GET", "/", {"accept": "text/html,*/*"})))
        self.assertFalse(waker.is_browser(("GET", "/", {"accept": "application/json"})))

    def test_redirects_name_only_the_mesh_address_and_exempt_the_wakers_own_dials(self):
        cfg = {"mesh4": "10.0.0.6", "mesh6": "fd0c:1d00::6", "targets": [{"ports": [3014]}, {"ports": [18789], "loopback": True}]}
        v4 = [" ".join(r) for r in waker.redirect_rules(cfg)]
        self.assertEqual(len(v4), 3)
        self.assertTrue(all("! --mark 0x2460" in r for r in v4))
        self.assertIn("-d 10.0.0.6/32 -m tcp --dport 3014 ", v4[0])
        self.assertIn("127.0.0.1/32", v4[2])


class Inspect(unittest.TestCase):
    def test_a_removed_container_is_absent_not_a_crash(self):
        real = waker.subprocess.run

        class Out:
            stdout = "\n/a|true|0|img|r:1|2026-12-26T00:00:00Z|healthy\n\n"
        waker.subprocess.run = lambda *a, **k: Out()
        try:
            found = waker.Docker().inspect(["gone", "a"])
        finally:
            waker.subprocess.run = real
        self.assertEqual(list(found), ["a"])
        self.assertEqual(waker.state_of(["gone"], found), "idle")


class FakeDocker:
    def __init__(self, running, images=("img1",), others=()):
        self.running, self.calls, self.others = running, [], list(others)

    def inspect(self, names):
        return {n: {"running": self.running, "exit": 0, "image": "img1", "ref": "r:1", "started": 0.0, "health": ""} for n in names}

    def start(self, names):
        self.calls.append("start")
        self.running = True

    compose_up = start

    def stop(self, names):
        self.calls.append("stop")
        self.running = False

    def remove(self, names):
        self.calls.append("remove")

    def rmi(self, image, ref):
        self.calls.append("rmi " + image)

    def other_images(self):
        return self.others

    def cpu(self, names):
        return 0.0

    def digests(self, names):
        return [["repo@sha256:aa"] for _ in names]


def make(docker, run_class="idle_disk", **extra):
    cfg = {"mesh4": "127.0.0.1", "hold_s": 5, "wake_timeout_s": 5, "targets": [dict(
        {"name": "s", "containers": ["a"], "ports": [1], "health": "/health", "run_class": run_class, "idle_after_min": 30,
         "canary": ["repo@sha256:aa"]}, **extra)]}
    return waker.Waker(cfg, docker)


class Proxy(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        async def backend(r, w):
            await r.read(4096)
            w.write(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
            await w.drain()
            w.close()
        self.backend = await asyncio.start_server(backend, "127.0.0.1", 0)
        self.port = self.backend.sockets[0].getsockname()[1]
        self.real = waker.original_dst, waker.Waker.dial
        waker.original_dst = lambda sock: ("127.0.0.1", self.port)

        async def dial(_, host, port):
            return await asyncio.open_connection(host, port)
        waker.Waker.dial = dial

    async def asyncTearDown(self):
        waker.original_dst, waker.Waker.dial = self.real
        self.backend.close()

    async def ask(self, w, path="/x", ua="python-client", accept="application/json"):
        w.t["s"]["ports"] = [self.port]
        front = await asyncio.start_server(lambda r, wr: w.handle(self.port, r, wr), "127.0.0.1", 0)
        r, wr = await asyncio.open_connection("127.0.0.1", front.sockets[0].getsockname()[1])
        wr.write(("GET %s HTTP/1.1\r\nHost: h\r\nUser-Agent: %s\r\nAccept: %s\r\n\r\n" % (path, ua, accept)).encode())
        out = await asyncio.wait_for(r.read(), 10)
        wr.close()
        front.close()
        return out

    async def test_a_request_wakes_and_is_passed_on(self):
        d = FakeDocker(running=False)
        out = await self.ask(make(d))
        self.assertTrue(out.endswith(b"ok"), out)
        self.assertEqual(d.calls, ["start"])

    async def test_a_client_that_vanished_does_not_pin_a_silent_upstream(self):
        async def mute(r, wr):
            await asyncio.sleep(30)
        silent = await asyncio.start_server(mute, "127.0.0.1", 0)
        self.addCleanup(silent.close)
        self.port = silent.sockets[0].getsockname()[1]
        w = make(FakeDocker(running=True))
        w.cfg["linger_s"] = 0.2
        w.healthy = lambda t: asyncio.sleep(0, True)
        w.t["s"]["ports"] = [self.port]
        front = await asyncio.start_server(lambda r, wr: w.handle(self.port, r, wr), "127.0.0.1", 0)
        self.addCleanup(front.close)
        r, wr = await asyncio.open_connection("127.0.0.1", front.sockets[0].getsockname()[1])
        wr.write(b"GET /x HTTP/1.1\r\n\r\n")
        await wr.drain()
        await asyncio.sleep(0.1)
        self.assertEqual(w.t["s"]["active"], 1)
        wr.close()
        await asyncio.sleep(0.6)
        self.assertEqual((w.t["s"]["active"], len(w.conns)), (0, 0))

    async def test_a_browser_gets_the_starting_page(self):
        out = await self.ask(make(FakeDocker(running=False)), accept="text/html")
        self.assertIn(b"503", out)
        self.assertIn(b"starting s", out)

    async def test_a_probe_does_not_wake(self):
        d = FakeDocker(running=False)
        out = await self.ask(make(d), path="/health", ua="c3-health-probe")
        self.assertIn(b"200 OK", out)
        self.assertIn(b'"idle"', out)
        self.assertEqual(d.calls, [])

    async def test_sweep_stops_disk_class_and_keeps_the_image(self):
        d = FakeDocker(running=True)
        w = make(d)
        w.t["s"]["last"] = 0
        self.assertEqual(await w.sweep(), ["s"])
        self.assertEqual(d.calls, ["stop"])
        self.assertEqual((await w.status())["idle_containers"], ["a"])

    async def test_sweep_removes_an_idle_pull_image_only_when_unused(self):
        for others, expected in (([], ["stop", "remove", "rmi img1"]), (["img1"], ["stop", "remove"])):
            d = FakeDocker(running=True, others=others)
            w = make(d, "idle_pull")
            w.t["s"]["last"] = 0
            await w.sweep()
            self.assertEqual(d.calls, expected)

    async def test_an_image_no_ci_wake_passed_is_never_stopped(self):
        for passed in ([], ["repo@sha256:old"]):
            d = FakeDocker(running=True)
            w = make(d, "idle_pull", canary=passed)
            w.t["s"]["last"] = 0
            self.assertEqual((await w.sweep(), d.calls), ([], []), passed)
        real = waker.canaried
        waker.canaried = lambda passed, digests: True  # mutant: the gate removed
        try:
            d = FakeDocker(running=True)
            w = make(d, canary=[])
            w.t["s"]["last"] = 0
            await w.sweep()
            self.assertEqual(d.calls, ["stop"], "without the gate the same service is stopped: the assertion above is what holds it")
        finally:
            waker.canaried = real
        self.assertFalse(waker.canaried(["x@sha256:1"], [["x@sha256:1"], ["y@sha256:2"]]), "one unproven container is enough")
        self.assertFalse(waker.canaried([], []))

    async def test_sweep_and_status_answer_when_docker_fails_on_a_service(self):
        d = FakeDocker(running=True)

        def broken(names):
            raise ValueError("unreadable")
        d.inspect = broken
        w = make(d)
        w.t["s"]["last"] = 0
        self.assertEqual(await w.sweep(), [])
        self.assertEqual((await w.status())["targets"]["s"]["state"], "error")

    async def test_stopped_by_the_stopper_survives_a_restart_of_the_waker(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = FakeDocker(running=True)
            w = make(d)
            w.cfg["state_file"] = os.path.join(tmp, "stopped.json")
            w.t["s"]["last"] = 0
            await w.sweep()
            again = waker.Waker(w.cfg, d)
            self.assertEqual(again.stopped, {"s"})
            w.t["s"]["last"] = 1234.0
            w.save()
            again = waker.Waker(w.cfg, d).t["s"]
            self.assertEqual((again["last"], again["last_request"]), (1234.0, None), "a redeploy must not restart the idle clock")


if __name__ == "__main__":
    unittest.main()
