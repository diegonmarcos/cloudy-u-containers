"""#2460 the CI canary: one real stop -> wake cycle of a managed service, with the waker's own code and the
image the fleet would pull. Passing prints the image digests to record in waker.targets[].canary; without
them the stopper never stops that service. Needs root, a Docker daemon and 10.0.0.6 on an interface.
usage: canary.py <containers repo root> <service dir>"""
import asyncio
import json
import os
import shutil
import sys
import tempfile

import waker


async def main(root, name):
    build = json.load(open(os.path.join(root, "infra-ops_idle-waker/build.json")))
    w = build["waker"]
    row = json.load(open(os.path.join(root, "_shared/run-classes.json")))["services"][name]
    target = next(t for t in w["targets"] if t["name"] == name)
    home = os.path.join(tempfile.mkdtemp(), target["project"])
    shutil.copytree(os.path.join(root, name, "dist"), home)
    t = dict(target, run_class=row["run_class"], idle_after_min=0, dir=home, canary=[])
    cfg = {"mesh4": w["mesh4"], "wake_timeout_s": w["wake_timeout_s"], "targets": [t]}
    d = waker.Docker()
    one = waker.Waker(cfg, d)
    s = one.t[name]
    d.compose_up(s)
    await one.wake(s)
    assert s["ready"], s["error"]
    digests = d.digests(s["containers"])
    assert all(digests), "an image without a registry digest cannot be canaried"
    s["canary"] = [x for per in digests for x in per]
    await asyncio.sleep(20)  # let start-up work end: a busy service is not stopped
    assert await one.sweep() == [name], "the stopper did not stop it"
    await one.refresh(s, 0)
    assert s["state"] == "idle", s["state"]
    if s["run_class"] == "idle_pull":
        assert d.inspect(s["containers"]) == {}, "containers were not removed"
    await one.wake(s)
    assert s["ready"], s["error"]
    print("CANARY PASSED %s wake %ss %s" % (name, s["wake_seconds"], " ".join(s["canary"])))


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1], sys.argv[2]))
