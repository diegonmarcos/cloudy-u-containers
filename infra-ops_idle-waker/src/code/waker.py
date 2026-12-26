"""#2460 the waker: the per-port socket proxy in front of every managed idle-class service.

No service changes its port and no Caddy route changes: a nat rule redirects what is dialled to a managed
service's mesh address (10.0.0.6:<port>, its fd0c twin and, where declared, 127.0.0.1:<port>) into this
process, which dials the real port with a socket mark the rule exempts. So Caddy, mesh clients and local
callers all arrive here. Stopping the waker removes the rules (fail open).

  request, service running  -> spliced through; the request time is recorded
  request, service idle     -> start it (compose up, which pulls, when the containers were removed);
                               a browser gets a "starting" page, any other client is held until the health
                               check answers, else 503 + Retry-After
  health probe, idle        -> 200 {"state": "idle"}; never wakes

Control listener (mesh): GET /status, POST /sweep (the Dagu idle stopper: stop what is past idle_after_min;
idle_pull also removes its containers and each image no other container uses). Volumes are never touched.
Databases are not in a target's container list, so they keep running. stdlib only.
"""
import asyncio
import json
import os
import re
import signal
import socket
import struct
import subprocess
import sys
import time
import urllib.request

MARK = 0x2460
CHAIN = "C3_WAKE"
SO_MARK = getattr(socket, "SO_MARK", 36)
SO_ORIGINAL_DST = 80
RUNNING, IDLE, STARTING, ERROR = "running", "idle", "starting", "error"
# a stop by us, by `docker stop` or by the kill after it; anything else is a crash and must be reported
CLEAN_EXITS = {0, 130, 137, 143}
REQUEST_LINE = re.compile(rb"^(GET|HEAD|POST|PUT|DELETE|OPTIONS|PATCH|PROPFIND|REPORT|MKCOL|MOVE|COPY) (\S+) HTTP/1\.[01]\r\n")
TOOL_UA = re.compile(r"^(curl|wget|node|undici|python|go-http-client|busybox|c3-health-probe|kube-probe)", re.I)


def log(event, **kw):
    print(json.dumps({"ts": round(time.time(), 3), "event": event, **kw}, sort_keys=True), flush=True)


def listen_port(port):
    return 20000 + port % 10000


def parse_request(data):
    """(method, path, headers) of an HTTP/1 request at the start of data, else None."""
    m = REQUEST_LINE.match(data)
    if not m:
        return None
    headers = {}
    for line in data.split(b"\r\n\r\n", 1)[0].split(b"\r\n")[1:]:
        name, sep, value = line.decode("latin-1").partition(":")
        if sep:
            headers[name.strip().lower()] = value.strip()
    return m.group(1).decode(), m.group(2).decode("latin-1").split("?", 1)[0], headers


def is_probe(req, paths):
    """A health check is not a use of the service: it neither wakes it nor keeps it awake. paths: the
    target's health path first, then any other path a monitor or gateway polls to ask "is it there"."""
    if not req:
        return False
    method, path, headers = req
    ua = headers.get("user-agent", "")
    if ua.startswith("c3-health-probe"):
        return True
    if method not in ("GET", "HEAD") or path not in paths:
        return False
    return path != "/" or not ua or bool(TOOL_UA.match(ua))


def probe_paths(t):
    return [t["health"], *t.get("probe_paths", [])]


def is_browser(req):
    if not req:
        return False
    method, _, headers = req
    return method == "GET" and "text/html" in headers.get("accept", "") and "upgrade" not in headers


def state_of(containers, found, ours=False):
    """containers: declared names; found: name -> {"running": bool, "exit": int}; ours: the stopper stopped
    them. idle = stopped by design, whatever exit code the app answered our stop with."""
    have = [found.get(n) for n in containers]
    if all(c and c["running"] for c in have):
        return RUNNING
    if not ours and any(c and not c["running"] and c["exit"] not in CLEAN_EXITS for c in have):
        return ERROR
    return IDLE


def due(now, state, last, started, idle_after_min, cpu):
    """Pure stop rule: running, no request and no (re)start for idle_after_min, and not busy."""
    return state == RUNNING and now - max(last, started) >= idle_after_min * 60 and cpu < 20.0


def removable_images(own, others):
    """own: image ids of the containers being removed; others: image ids of every other container on the host."""
    return sorted(set(own) - set(others))


def idle_containers(targets, states):
    """The containers a health check must not report: those of targets that are idle or starting."""
    return sorted(n for t in targets if states.get(t["name"]) in (IDLE, STARTING) for n in t["containers"])


def canaried(passed, digests):
    """Canary rule: passed = the image digests a CI wake of this service went through (waker.targets canary);
    digests = per container, the registry digests of the image it runs. Every container must match, else the
    service is never stopped: an image nobody has woken may not come back."""
    return bool(digests) and all(set(d) & set(passed) for d in digests)


def redirect_rules(cfg, v6=False):
    out = []
    for t in cfg["targets"]:
        for port in t["ports"]:
            hosts = [cfg["mesh6"] if v6 else cfg["mesh4"]]
            if t.get("loopback"):
                hosts.append("::1" if v6 else "127.0.0.1")
            for host in hosts:
                out.append(["-p", "tcp", "-d", host + ("/128" if v6 else "/32"), "-m", "tcp", "--dport", str(port),
                            "-m", "mark", "!", "--mark", hex(MARK), "-j", "REDIRECT", "--to-ports", str(listen_port(port))])
    return out


def sh(*cmd, timeout=900):
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    if p.returncode != 0:
        raise RuntimeError("%s: %s" % (" ".join(cmd[:4]), (p.stderr or p.stdout).strip()[-400:]))
    return p.stdout


def quiet(*cmd):
    return subprocess.run(cmd, capture_output=True, text=True).returncode == 0


def apply_rules(cfg):
    for tool, v6 in (("iptables", False), ("ip6tables", True)):
        quiet(tool, "-t", "nat", "-N", CHAIN)
        for rule in redirect_rules(cfg, v6):
            if not quiet(tool, "-t", "nat", "-C", CHAIN, *rule):
                sh(tool, "-t", "nat", "-A", CHAIN, *rule)
        for hook in ("PREROUTING", "OUTPUT"):
            if not quiet(tool, "-t", "nat", "-C", hook, "-j", CHAIN):
                sh(tool, "-t", "nat", "-I", hook, "1", "-j", CHAIN)


def remove_rules():
    for tool in ("iptables", "ip6tables"):
        for hook in ("PREROUTING", "OUTPUT"):
            quiet(tool, "-t", "nat", "-D", hook, "-j", CHAIN)
        quiet(tool, "-t", "nat", "-F", CHAIN)
        quiet(tool, "-t", "nat", "-X", CHAIN)


class Docker:
    def inspect(self, names):
        out = subprocess.run(["docker", "inspect", "--type", "container", "-f",
                              "{{.Name}}|{{.State.Running}}|{{.State.ExitCode}}|{{.Image}}|{{.Config.Image}}|{{.State.StartedAt}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}", *names],
                             capture_output=True, text=True).stdout
        found = {}
        # a name with no container prints an empty line: idle_pull removes them, so that is the normal idle answer
        for line in (x for x in out.splitlines() if x.count("|") == 6):
            name, running, code, image, ref, started, health = line.split("|")
            found[name.lstrip("/")] = {"running": running == "true", "exit": int(code), "image": image, "ref": ref,
                                       "started": _epoch(started), "health": health}
        return found

    def cpu(self, names):
        out = sh("docker", "stats", "--no-stream", "--format", "{{.CPUPerc}}", *names, timeout=60)
        return sum(float(x.rstrip("%") or 0) for x in out.split())

    def digests(self, names):
        return [sh("docker", "image", "inspect", "-f", "{{range .RepoDigests}}{{.}} {{end}}", c["image"]).split()
                for c in self.inspect(names).values()]

    def other_images(self):
        ids = sh("docker", "ps", "-aq").split()
        return sh("docker", "inspect", "--type", "container", "-f", "{{.Image}}", *ids).split() if ids else []

    def start(self, names):
        sh("docker", "start", *names)

    def stop(self, names):
        for n in names:
            sh("docker", "stop", "-t", "30", n)

    def remove(self, names):
        sh("docker", "rm", *names)  # never -v: volumes stay

    def rmi(self, image, ref):
        if not quiet("docker", "rmi", image):
            quiet("docker", "rmi", ref)

    def compose_up(self, t):
        base = ["docker", "compose", "--project-directory", t["dir"], "-f", t["dir"] + "/compose/docker-compose.yml",
                "-p", t["project"]]
        if os.path.exists(t["dir"] + "/.secrets"):
            base += ["--env-file", t["dir"] + "/.secrets"]
        for image in sh(*base, "config", "--images").split():
            if not quiet("docker", "image", "inspect", image):
                sh("docker", "pull", "-q", image, timeout=1800)
        sh(*base, "up", "-d", "--no-build", "--no-recreate", timeout=1800)


def _epoch(stamp):
    m = re.match(r"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)", stamp)
    if not m or stamp.startswith("0001"):
        return 0.0
    import calendar
    return float(calendar.timegm(time.strptime(m.group(1), "%Y-%m-%dT%H:%M:%S")))


class Waker:
    def __init__(self, cfg, docker):
        self.cfg, self.docker = cfg, docker
        self.stopped = set()
        saved = {}
        self.conns = set()  # the loop holds tasks only weakly: a half-closed splice would be collected mid-flight
        try:
            with open(cfg["state_file"]) as f:
                state = json.load(f)
            self.stopped, saved = set(state["stopped"]), state["last"]
        except (KeyError, TypeError, OSError, ValueError):
            pass
        boot = time.time()
        self.t = {t["name"]: dict(t, state=IDLE, ready=False, last=boot, last_request=None, active=0, wakes=0,
                                  wake_seconds=None, error=None, task=None, lock=asyncio.Lock(), checked=0.0,
                                  started=0.0) for t in cfg["targets"]}
        for name, t in self.t.items():
            if name in saved:
                t["last"], t["last_request"] = saved[name]

    def save(self):
        """Request times survive a redeploy of the waker: otherwise each one restarts every idle clock."""
        if self.cfg.get("state_file"):
            with open(self.cfg["state_file"], "w") as f:
                json.dump({"stopped": sorted(self.stopped), "last": {n: [t["last"], t["last_request"]] for n, t in self.t.items()}}, f)

    def remember(self, name, stopped=True):
        before = set(self.stopped)
        (self.stopped.add if stopped else self.stopped.discard)(name)
        if before != self.stopped:
            self.save()

    def forget(self, name):
        self.remember(name, False)

    async def refresh(self, t, max_age=2.0):
        if time.time() - t["checked"] < max_age:
            return
        found = await asyncio.to_thread(self.docker.inspect, t["containers"])
        t["checked"] = time.time()
        t["started"] = max([c["started"] for c in found.values() if c["running"]] or [0.0])
        state = state_of(t["containers"], found, t["name"] in self.stopped)
        if t["task"] and not t["task"].done():
            t["state"] = STARTING
            return
        if state == RUNNING:
            t["error"] = None
            self.forget(t["name"])
            if not t["ready"]:
                # up longer than a wake may take: pass requests through even if its health path stays red
                t["ready"] = time.time() - t["started"] > self.cfg.get("wake_timeout_s", 900) or await self.healthy(t)
            t["state"] = RUNNING if t["ready"] else STARTING
        else:
            t["ready"] = False
            t["state"] = ERROR if t["error"] else state

    async def healthy(self, t):
        if t.get("docker_health"):
            found = await asyncio.to_thread(self.docker.inspect, t["containers"])
            if any(c["health"] not in ("", "healthy") for c in found.values()):
                return False
        try:
            r, w = await self.dial(self.cfg["mesh4"] if not t.get("loopback") else "127.0.0.1", t["ports"][0])
            try:
                w.write(("GET %s HTTP/1.1\r\nHost: localhost\r\nUser-Agent: c3-health-probe\r\nConnection: close\r\n\r\n"
                         % t["health"]).encode())
                await w.drain()
                line = await asyncio.wait_for(r.readline(), 5)
            finally:
                w.close()
            parts = line.split()
            return len(parts) > 1 and parts[1].isdigit() and int(parts[1]) < 500
        except (OSError, asyncio.TimeoutError):
            return False

    async def dial(self, host, port):
        s = socket.socket(socket.AF_INET6 if ":" in host else socket.AF_INET, socket.SOCK_STREAM)
        s.setblocking(False)
        try:
            s.setsockopt(socket.SOL_SOCKET, SO_MARK, MARK)
            await asyncio.wait_for(asyncio.get_running_loop().sock_connect(s, (host, port)), 5)
        except BaseException:
            s.close()
            raise
        return await asyncio.open_connection(sock=s)

    def wake(self, t):
        if not t["task"] or t["task"].done():
            t["state"] = STARTING
            t["task"] = asyncio.create_task(self._wake(t))
        return t["task"]

    async def _wake(self, t):
        async with t["lock"]:
            began = time.time()
            try:
                found = await asyncio.to_thread(self.docker.inspect, t["containers"])
                if len(found) == len(t["containers"]):
                    await asyncio.to_thread(self.docker.start, list(reversed(t["containers"])))
                else:
                    await asyncio.to_thread(self.docker.compose_up, t)
                deadline = began + self.cfg.get("wake_timeout_s", 900)
                while not await self.healthy(t):
                    if time.time() > deadline:
                        raise RuntimeError("health check %s not green after %ds" % (t["health"], deadline - began))
                    await asyncio.sleep(1)
                t.update(ready=True, state=RUNNING, error=None, last=time.time())
                self.forget(t["name"])
                t["wakes"] += 1
                t["wake_seconds"] = round(time.time() - began, 1)
                log("woken", service=t["name"], seconds=t["wake_seconds"])
            except Exception as e:  # one report per failed state, with the reason
                first = t["error"] is None
                t.update(state=ERROR, ready=False, error=str(e)[:500])
                log("wake_failed", service=t["name"], error=t["error"])
                if first:
                    await asyncio.to_thread(self.alert, t)

    def alert(self, t):
        if not self.cfg.get("ntfy"):
            return
        req = urllib.request.Request(self.cfg["ntfy"], data=("The waker cannot start %s: %s" % (t["name"], t["error"])).encode(),
                                     headers={"Title": "Wake failed: " + t["name"], "Priority": "4", "Tags": "warning"})
        try:
            urllib.request.urlopen(req, timeout=10).close()
        except OSError as e:
            log("alert_failed", error=str(e))

    async def handle(self, port, reader, writer):
        task = asyncio.current_task()
        self.conns.add(task)
        task.add_done_callback(self.conns.discard)
        try:
            sock = writer.get_extra_info("socket")
            orig = original_dst(sock)
            if not orig or orig[1] != port:
                return  # not redirected: nobody dials the waker's own port
            t = next(x for x in self.t.values() if port in x["ports"])
            data = await asyncio.wait_for(reader.read(65536), 60)
            if not data:
                return
            req = parse_request(data)
            probe = is_probe(req, probe_paths(t))
            await self.refresh(t)
            if not t["ready"]:
                if probe:
                    return await reply(writer, 503 if t["state"] == ERROR else 200, {"state": t["state"], "service": t["name"]})
                t["last"] = time.time()
                t["last_request"] = t["last"]
                log("wake", service=t["name"], path=req[1] if req else None,
                    agent=req[2].get("user-agent") if req else None, peer=writer.get_extra_info("peername")[0])
                task = self.wake(t)
                if is_browser(req):
                    return await starting_page(writer, t["name"])
                await asyncio.wait([task], timeout=self.cfg.get("hold_s", 90))
                if not t["ready"]:
                    return await reply(writer, 503, {"state": t["state"], "service": t["name"], "error": t["error"]}, retry=15)
            try:
                up_r, up_w = await self.dial(orig[0], orig[1])
            except (OSError, asyncio.TimeoutError):
                t["ready"], t["checked"] = False, 0.0
                return await reply(writer, 503, {"state": "unreachable", "service": t["name"]}, retry=5)
            await self.splice(t, data, reader, writer, up_r, up_w)
        except (OSError, asyncio.TimeoutError):
            pass
        finally:
            writer.close()

    async def splice(self, t, first, reader, writer, up_r, up_w):
        conn = {"probe": False}

        def seen(chunk):
            req = parse_request(chunk)
            if req:
                conn["probe"] = is_probe(req, probe_paths(t))
            if not conn["probe"]:
                t["last"] = t["last_request"] = time.time()

        async def pipe(src, dst, inbound):
            while True:
                chunk = await src.read(65536)
                if not chunk:
                    break
                if inbound:
                    seen(chunk)
                elif not conn["probe"]:
                    t["last"] = time.time()
                dst.write(chunk)
                await dst.drain()
            if dst.can_write_eof():
                dst.write_eof()

        seen(first)
        t["active"] += 1
        try:
            up_w.write(first)
            ways = [asyncio.create_task(pipe(reader, up_w, True)), asyncio.create_task(pipe(up_r, writer, False))]
            # once one side is done the other gets a bounded time to finish: a vanished client must not pin it open
            _, pending = await asyncio.wait(ways, return_when=asyncio.FIRST_COMPLETED)
            if pending:
                _, pending = await asyncio.wait(pending, timeout=self.cfg.get("linger_s", 300))
                for way in pending:
                    way.cancel()
            for way in ways:
                if way.done() and not way.cancelled():
                    way.exception()
        finally:
            t["active"] -= 1
            up_w.close()

    async def sweep(self):
        stopped = []
        for t in self.t.values():
            try:
                await self.refresh(t, 0)
            except Exception as e:  # one unreadable service must not take the sweep (and the others) down with it
                log("refresh_failed", service=t["name"], error=str(e)[:500])
                continue
            # an open connection keeps it awake only while bytes still move (idle keepalives do not)
            if not due(time.time(), t["state"], t["last"], t["started"], t["idle_after_min"], 0.0):
                continue
            async with t["lock"]:
                try:
                    cpu = await asyncio.to_thread(self.docker.cpu, t["containers"])
                    if not due(time.time(), t["state"], t["last"], t["started"], t["idle_after_min"], cpu):
                        continue
                    if not canaried(t.get("canary", []), await asyncio.to_thread(self.docker.digests, t["containers"])):
                        log("not_canaried", service=t["name"])
                        continue
                    found = await asyncio.to_thread(self.docker.inspect, t["containers"])
                    t.update(ready=False, state=IDLE, checked=0.0)
                    self.remember(t["name"])
                    await asyncio.to_thread(self.docker.stop, t["containers"])
                    if t["run_class"] == "idle_pull":
                        await asyncio.to_thread(self.docker.remove, t["containers"])
                        others = await asyncio.to_thread(self.docker.other_images)
                        refs = {c["image"]: c["ref"] for c in found.values()}
                        for image in removable_images(refs, others):
                            await asyncio.to_thread(self.docker.rmi, image, refs[image])
                    stopped.append(t["name"])
                    log("stopped", service=t["name"], run_class=t["run_class"])
                except Exception as e:
                    log("stop_failed", service=t["name"], error=str(e)[:500])
        return stopped

    async def status(self):
        for t in self.t.values():
            try:
                await self.refresh(t, 10)
            except Exception as e:
                t.update(state=ERROR, error=str(e)[:500])
        now = time.time()
        return {
            "targets": {n: {"run_class": t["run_class"], "state": t["state"], "containers": t["containers"],
                            "idle_after_min": t["idle_after_min"], "last_request": _iso(t["last_request"]),
                            "last_request_at": int(t["last_request"]) if t["last_request"] else None,
                            "quiet_seconds": int(now - t["last"]), "active_connections": t["active"], "wakes": t["wakes"],
                            "last_wake_seconds": t["wake_seconds"], "error": t["error"],
                            "canaried_images": t.get("canary", [])} for n, t in self.t.items()},
            "idle_containers": idle_containers(self.cfg["targets"], {n: t["state"] for n, t in self.t.items()}),
        }

    async def control(self, reader, writer):
        try:
            req = parse_request(await asyncio.wait_for(reader.read(8192), 10))
            if req and req[0] == "GET" and req[1] == "/status":
                await reply(writer, 200, await self.status())
            elif req and req[0] == "POST" and req[1] == "/sweep":
                await reply(writer, 200, {"stopped": await self.sweep()})
            else:
                await reply(writer, 404, {"error": "GET /status or POST /sweep"})
        except (OSError, asyncio.TimeoutError):
            pass
        finally:
            writer.close()


def _iso(ts):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ts)) if ts else None


def original_dst(sock):
    """The address the client dialled before the nat redirect, from the kernel's conntrack."""
    try:
        if sock.family == socket.AF_INET:
            raw = sock.getsockopt(socket.SOL_IP, SO_ORIGINAL_DST, 16)
            return socket.inet_ntoa(raw[4:8]), struct.unpack("!H", raw[2:4])[0]
        raw = sock.getsockopt(socket.IPPROTO_IPV6, SO_ORIGINAL_DST, 28)
        return socket.inet_ntop(socket.AF_INET6, raw[8:24]), struct.unpack("!H", raw[2:4])[0]
    except OSError:
        return None


async def reply(writer, code, body, retry=None):
    data = json.dumps(body).encode()
    head = "HTTP/1.1 %d %s\r\nContent-Type: application/json\r\nContent-Length: %d\r\nConnection: close\r\n" % (
        code, "OK" if code == 200 else "Unavailable" if code == 503 else "Not Found", len(data))
    if retry:
        head += "Retry-After: %d\r\n" % retry
    writer.write(head.encode() + b"\r\n" + data)
    await writer.drain()


async def starting_page(writer, name):
    short = name.split("_", 1)[-1]
    data = ("<!doctype html><meta charset=utf-8><meta http-equiv=refresh content=4><title>starting %s</title>"
            "<body style='font:16px system-ui;background:#0b0f14;color:#cdd9e5;padding:3em'>starting %s &hellip;"
            "<p>It was stopped while idle. This page reloads by itself." % (short, short)).encode()
    writer.write(b"HTTP/1.1 503 Unavailable\r\nContent-Type: text/html; charset=utf-8\r\nRetry-After: 4\r\n"
                 b"Cache-Control: no-store\r\nConnection: close\r\nContent-Length: %d\r\n\r\n" % len(data) + data)
    await writer.drain()


async def main():
    cfg = json.loads(os.environ["WAKER_CONFIG"])
    waker = Waker(cfg, Docker())
    servers = []
    for t in cfg["targets"]:
        for port in t["ports"]:
            for host in ("0.0.0.0", "::"):
                handler = lambda r, w, p=port: waker.handle(p, r, w)
                servers.append(await asyncio.start_server(handler, host, listen_port(port)))
    for host in (cfg["mesh4"], "127.0.0.1"):
        servers.append(await asyncio.start_server(waker.control, host, cfg["control_port"]))
    apply_rules(cfg)
    stop = asyncio.Event()
    for sig in (signal.SIGTERM, signal.SIGINT):
        asyncio.get_running_loop().add_signal_handler(sig, stop.set)
    log("ready", targets=list(waker.t))
    try:
        while not stop.is_set():
            try:
                await asyncio.wait_for(stop.wait(), 30)
            except asyncio.TimeoutError:
                await asyncio.to_thread(apply_rules, cfg)
                waker.save()
    finally:
        waker.save()
        remove_rules()


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
