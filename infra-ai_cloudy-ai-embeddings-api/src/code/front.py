"""The on-demand front of the embeddings service (#2133): a tiny always-on mesh listener that wakes the model container.

The Infinity container (cloudy-ai-embeddings-api, about 1.7 GB resident) is stopped by default. This front owns the mesh address
10.0.0.6:7997 that every consumer dials. A request that needs the models while the container is stopped starts it through the
Docker socket, holds the request until the backend answers /ready (model load time), then proxies it; an idle timer stops the
container again. The model volume is never touched, so a start is a load from disk, not a download.

  GET  /health   answers at once with the REAL state (stopped (on-demand) | starting | running | stopping); never wakes.
  GET  /ready    200 only while the backend is loaded; 503 {"state": ...} otherwise; never wakes.
  POST /wake     starts the container in the background (pre-warm, 202); never holds.
  /embeddings /rerank /models /pdf wake if needed, wait, proxy; any other path is 404 and wakes nothing.
                  /pdf only needs the process, not the
                 models, so it waits for /health instead of /ready.

One request per connection (Connection: close both ways), so the proxy never parses bodies: it forwards the head and pipes bytes.
Declared in build.json (runtime.on_demand) and rendered to the environment by compose.nix; stdlib only.
"""
import asyncio
import json
import os
import re
import sys
import time

STATE_STOPPED = "stopped (on-demand)"
STATE_STARTING = "starting"
STATE_RUNNING = "running"
STATE_STOPPING = "stopping"

NO_WAKE_PATHS = {"/health", "/ready", "/wake"}
# #2232 only the service's own endpoints are a demand for it. Anything else (a health probe on "/", a scanner) is answered 404 and
# leaves the model container stopped: probes on "/" had woken it several times a day.
WAKE_PATHS = {"/embeddings", "/rerank", "/models", "/pdf"}
LIVENESS_ONLY_PATHS = {"/pdf"}  # served by the gate as soon as the process listens; needs no models
NAME_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]*$")


def log(event, **kw):
    print(json.dumps({"ts": round(time.time(), 3), "event": event, **kw}, sort_keys=True), flush=True)


def should_stop(running, inflight, last_activity, now, idle_s):
    """Pure idle rule: stop only a running backend with no request in flight that has been quiet for idle_s seconds."""
    return bool(running) and inflight == 0 and (now - last_activity) >= idle_s


def classify(running, ready, waking, stopping):
    """The state label the health channel reads: a stopped on-demand container is a state, never 'down'."""
    if stopping:
        return STATE_STOPPING
    if running and ready:
        return STATE_RUNNING
    if running or waking:
        return STATE_STARTING
    return STATE_STOPPED


def parse_head(raw):
    """Returns (method, path, version, headers[list of (name, value)]) from a request head (bytes up to CRLFCRLF)."""
    lines = raw.decode("latin-1").split("\r\n")
    parts = lines[0].split(" ")
    if len(parts) != 3:
        raise ValueError("bad request line")
    headers = []
    for ln in lines[1:]:
        if not ln:
            continue
        name, sep, value = ln.partition(":")
        if not sep:
            raise ValueError("bad header")
        headers.append((name.strip(), value.strip()))
    path = parts[1].split("?", 1)[0]
    return parts[0], path, parts[2], headers, parts[1]


def rewrite_head(method, target, version, headers):
    """The head forwarded to the backend: hop-by-hop connection headers dropped, Connection: close forced."""
    drop = {"connection", "proxy-connection", "keep-alive"}
    out = ["%s %s %s" % (method, target, version)]
    out += ["%s: %s" % (n, v) for n, v in headers if n.lower() not in drop]
    out.append("Connection: close")
    return ("\r\n".join(out) + "\r\n\r\n").encode("latin-1")


def needs_wake(method, path):
    return path in WAKE_PATHS


class DockerSocket:
    """The only Docker calls the front makes: inspect, start and stop of ONE named container, over the unix socket."""

    def __init__(self, container, sock="/var/run/docker.sock"):
        if not NAME_RE.match(container):
            raise ValueError("bad container name")
        self.container, self.sock = container, sock

    async def _call(self, method, path):
        reader, writer = await asyncio.open_unix_connection(self.sock)
        try:
            writer.write(("%s %s HTTP/1.0\r\nHost: docker\r\nContent-Length: 0\r\n\r\n" % (method, path)).encode())
            await writer.drain()
            raw = await reader.read()
        finally:
            writer.close()
        head, _, body = raw.partition(b"\r\n\r\n")
        status = int(head.split(b" ", 2)[1])
        if b"transfer-encoding: chunked" in head.lower():
            body = _dechunk(body)
        return status, body

    async def running(self):
        status, body = await self._call("GET", "/containers/%s/json" % self.container)
        if status == 404:
            return False
        if status != 200:
            raise RuntimeError("docker inspect %s" % status)
        return bool(json.loads(body)["State"]["Running"])

    async def start(self):
        status, _ = await self._call("POST", "/containers/%s/start" % self.container)
        if status not in (204, 304):
            raise RuntimeError("docker start %s" % status)

    async def stop(self, grace=30):
        status, _ = await self._call("POST", "/containers/%s/stop?t=%d" % (self.container, grace))
        if status not in (204, 304, 404):
            raise RuntimeError("docker stop %s" % status)


def _dechunk(body):
    out, i = b"", 0
    while True:
        j = body.find(b"\r\n", i)
        if j < 0:
            return out
        n = int(body[i:j].split(b";")[0] or b"0", 16)
        if n == 0:
            return out
        out += body[j + 2:j + 2 + n]
        i = j + 2 + n + 2


async def http_status(host, port, path, timeout=3.0):
    """Status code of GET path on host:port, or None when nothing answers."""
    try:
        reader, writer = await asyncio.wait_for(asyncio.open_connection(host, port), timeout)
        try:
            writer.write(("GET %s HTTP/1.0\r\nHost: %s\r\n\r\n" % (path, host)).encode())
            await writer.drain()
            line = await asyncio.wait_for(reader.readline(), timeout)
        finally:
            writer.close()
        return int(line.split(b" ")[1])
    except (OSError, asyncio.TimeoutError, ValueError, IndexError):
        return None


class Controller:
    """Wake and idle logic. The clock, the docker client and the probe are injected so the unit tests drive them with fakes."""

    def __init__(self, docker, probe, idle_s, wake_timeout_s, poll_s=1.0, clock=time.monotonic, sleep=asyncio.sleep):
        self.docker, self.probe = docker, probe
        self.idle_s, self.wake_timeout_s, self.poll_s = idle_s, wake_timeout_s, poll_s
        self.clock, self.sleep = clock, sleep
        self.inflight = 0
        self.last_activity = clock()
        self.waking = False
        self.stopping = False
        self.last_wake_seconds = None
        self.wakes = 0
        self.idle_stops = 0
        self.last_error = None
        self.lock = asyncio.Lock()

    def touch(self):
        self.last_activity = self.clock()

    async def state(self):
        running = await self.docker.running()
        ready = running and (await self.probe("/ready")) == 200
        return classify(running, ready, self.waking, self.stopping), running, ready

    async def ensure_ready(self, path="/models"):
        """Starts the container when stopped and waits until the backend answers; raises TimeoutError past wake_timeout_s."""
        probe_path = "/health" if path in LIVENESS_ONLY_PATHS else "/ready"
        if await self.docker.running() and (await self.probe(probe_path)) == 200:
            return 0.0
        async with self.lock:  # one wake for any number of concurrent requests
            if await self.docker.running() and (await self.probe(probe_path)) == 200:
                return 0.0
            t0 = self.clock()
            self.waking = True
            try:
                if not await self.docker.running():
                    log("wake", reason="request", path=path)
                    await self.docker.start()
                    self.wakes += 1
                while (await self.probe(probe_path)) != 200:
                    # The backend can stop while a request waits for it: a request that arrived while it was running but not
                    # ready (a redeploy recreating it, a crash or OOM kill during the model load) used to poll a stopped
                    # container until wake_timeout_s and answer 503, and every request queued on the lock behind it waited
                    # the same 420 s (oci-apps 2026-12-23 05:49Z: wake_timeout 420.3 s with no wake logged). Start it again.
                    if not await self.docker.running():
                        log("wake", reason="stopped_while_waiting", path=path)
                        await self.docker.start()
                        self.wakes += 1
                    if self.clock() - t0 > self.wake_timeout_s:
                        self.last_error = "not ready after %ds" % self.wake_timeout_s
                        log("wake_timeout", seconds=round(self.clock() - t0, 1))
                        raise TimeoutError(self.last_error)
                    await self.sleep(self.poll_s)
                took = self.clock() - t0
                if probe_path == "/ready":
                    self.last_wake_seconds = round(took, 1)
                self.last_error = None
                log("ready", seconds=round(took, 1), path=path)
                return took
            finally:
                self.waking = False
                self.touch()

    async def idle_check(self):
        """One idle-timer tick: stops the container when should_stop says so. Returns True when it stopped it."""
        if self.lock.locked():
            return False
        running = await self.docker.running()
        if not should_stop(running, self.inflight, self.last_activity, self.clock(), self.idle_s):
            return False
        async with self.lock:
            if self.inflight != 0 or not should_stop(True, self.inflight, self.last_activity, self.clock(), self.idle_s):
                return False
            self.stopping = True
            try:
                log("idle_stop", idle_s=round(self.clock() - self.last_activity, 1))
                await self.docker.stop()
                self.idle_stops += 1
                return True
            finally:
                self.stopping = False

    async def idle_loop(self, tick_s=15.0):
        while True:
            await self.sleep(tick_s)
            try:
                await self.idle_check()
            except Exception as e:  # noqa: BLE001 - a docker hiccup must not kill the front
                self.last_error = "idle: %s" % e
                log("idle_error", error=str(e)[:200])


def health_doc(ctl, state, running, ready):
    return {"status": "ok", "service": "embeddings-api", "on_demand": True, "state": state, "backend_running": running,
            "ready": ready, "inflight": ctl.inflight, "idle_timeout_s": ctl.idle_s,
            "idle_for_s": round(ctl.clock() - ctl.last_activity, 1), "wake_timeout_s": ctl.wake_timeout_s,
            "last_wake_seconds": ctl.last_wake_seconds, "wakes": ctl.wakes, "idle_stops": ctl.idle_stops,
            "last_error": ctl.last_error}


async def respond(writer, status, doc, extra=()):
    reason = {200: "OK", 202: "Accepted", 400: "Bad Request", 404: "Not Found", 502: "Bad Gateway", 503: "Service Unavailable"}.get(status, "OK")
    body = json.dumps(doc).encode()
    head = ["HTTP/1.1 %d %s" % (status, reason), "Content-Type: application/json", "Content-Length: %d" % len(body),
            "Connection: close"] + list(extra)
    writer.write(("\r\n".join(head) + "\r\n\r\n").encode() + body)
    await writer.drain()


async def pipe(reader, writer, ctl):
    try:
        while True:
            chunk = await reader.read(65536)
            if not chunk:
                break
            ctl.touch()
            writer.write(chunk)
            await writer.drain()
    except (OSError, asyncio.CancelledError):
        pass
    finally:
        try:
            writer.close()
        except OSError:
            pass


async def handle(ctl, backend, reader, writer):
    counted = False  # only a request that needs the models is activity; probes (/health, /ready, /wake) must not keep it awake
    try:
        try:
            raw = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 30)
            method, path, version, headers, target = parse_head(raw)
        except (asyncio.TimeoutError, asyncio.IncompleteReadError, asyncio.LimitOverrunError, ValueError, OSError):
            return await respond(writer, 400, {"detail": "bad request"})
        if needs_wake(method, path):
            ctl.inflight += 1
            counted = True
            ctl.touch()
        if method == "GET" and path == "/health":
            state, running, ready = await ctl.state()
            return await respond(writer, 200, health_doc(ctl, state, running, ready), ["X-On-Demand-State: %s" % state])
        if method == "GET" and path == "/ready":
            state, running, ready = await ctl.state()
            if ready:
                return await respond(writer, 200, {"ready": True, "state": state})
            return await respond(writer, 503, {"detail": state, "state": state, "ready": False}, ["Retry-After: 30"])
        if path == "/wake":
            state, _, _ = await ctl.state()
            if state == STATE_STOPPED:
                asyncio.get_running_loop().create_task(_wake_quietly(ctl))
                state = STATE_STARTING
            return await respond(writer, 202, {"state": state})
        if not needs_wake(method, path):
            return await respond(writer, 404, {"detail": "no such endpoint"})
        try:
            await ctl.ensure_ready(path)
        except (TimeoutError, RuntimeError, OSError) as e:
            return await respond(writer, 503, {"detail": "embeddings backend not ready: %s" % e, "state": STATE_STARTING},
                                 ["Retry-After: 30"])
        try:
            b_reader, b_writer = await asyncio.open_connection(*backend)
        except OSError as e:
            return await respond(writer, 502, {"detail": "backend unreachable: %s" % e})
        b_writer.write(rewrite_head(method, target, version, headers))  # body bytes already buffered in [reader] flow through pipe()
        await b_writer.drain()
        up = asyncio.get_running_loop().create_task(pipe(reader, b_writer, ctl))
        try:
            await pipe(b_reader, writer, ctl)
        finally:
            up.cancel()
            b_writer.close()
    finally:
        if counted:
            ctl.inflight -= 1
            ctl.touch()
        try:
            writer.close()
        except OSError:
            pass


async def _wake_quietly(ctl):
    try:
        await ctl.ensure_ready("/models")
    except Exception as e:  # noqa: BLE001
        log("wake_error", error=str(e)[:200])


def config(env=os.environ):
    return {"bind": env.get("BIND_HOST", "10.0.0.6"), "port": int(env.get("PORT", "7997")),
            "backend": (env.get("BACKEND_HOST", "127.0.0.1"), int(env.get("BACKEND_PORT", "7998"))),
            "container": env.get("BACKEND_CONTAINER", "cloudy-ai-embeddings-api"),
            "idle_s": float(env.get("IDLE_TIMEOUT_S", "900")), "wake_timeout_s": float(env.get("WAKE_TIMEOUT_S", "420"))}


async def main():
    c = config()
    host, port = c["backend"]

    async def probe(path):
        return await http_status(host, port, path)

    ctl = Controller(DockerSocket(c["container"]), probe, c["idle_s"], c["wake_timeout_s"])
    server = await asyncio.start_server(lambda r, w: handle(ctl, c["backend"], r, w), c["bind"], c["port"], limit=1 << 16)
    log("listening", bind=c["bind"], port=c["port"], backend="%s:%d" % c["backend"], container=c["container"],
        idle_s=c["idle_s"], wake_timeout_s=c["wake_timeout_s"])
    asyncio.get_running_loop().create_task(ctl.idle_loop())
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        sys.exit(0)
