// #2486 micro hosts are probed less often, the declaration names them, and a probe of a host never overlaps itself.
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { cadenceFor, coalescer, due, DEFAULT_CADENCE } from "./code/shared/libs/probe-cadence.ts";
import { pathCmd } from "./code/shared/libs/host-probe.ts";
import { remoteShellWrap } from "./code/shared/libs/shell-quote.ts";

const decl = readFileSync(new URL("../../_shared/host-classes.json", import.meta.url), "utf8");
const micro = cadenceFor(decl, ["oci-E2-f_1", "oci-analytics"]);
assert.ok(micro.fullEveryTicks >= 5 && !micro.hostSample && micro.pathEveryTicks >= 15 && micro.pathTries === 1, JSON.stringify(micro));
assert.deepEqual(cadenceFor(decl, ["oci-apps"]), DEFAULT_CADENCE, "a host the declaration does not name keeps the default");
assert.deepEqual(cadenceFor("not json", ["oci-analytics"]), DEFAULT_CADENCE);
assert.deepEqual([1, 2, 5, 6, 11].map((t) => due(t, 5)), [true, false, false, true, true]);

// overlapping probe runs: the second call of a running key starts nothing
let started = 0, release!: () => void;
const once = coalescer<number>();
const run = () => { started++; return new Promise<number>((r) => { release = () => r(started); }); };
const a = once("vm", run), b = once("vm", run);
assert.equal(a, b);
assert.equal(started, 1, "an overlapping run was started");
release(); await a;
once("vm", () => { started++; return Promise.resolve(0); });
assert.equal(started, 2, "a finished key runs again");

// the path probe holds a lock on the probing host and takes the declared number of tries
const t = [{ to: "x", family: "v4" as const, ip: "10.0.0.1" }];
const one = pathCmd(t, "https://e/", "10.0.0.1", "n", "fd0c", 1);
assert.match(one, /flock -n 9/);
assert.match(one, /for i in 1; do/);
assert.match(pathCmd(t, "https://e/", "10.0.0.1", "n", "fd0c"), /for i in 1 2 3; do/);
// a second run while the lock is held reports BUSY and probes nothing
const lock = "/tmp/c3-path-probe.lock";
const busy = spawnSync("bash", ["-c", `exec 8>${lock}; flock -n 8 || exit 9; bash -c '${one.replace(/'/g, "'\\''")}'`], { encoding: "utf8", timeout: 20_000 });
assert.equal(busy.stdout.trim(), "BUSY", busy.stderr);

// one shell on the remote: the login shell is replaced, not stacked
assert.match(remoteShellWrap("true"), /^exec bash -c /);
console.log("probe cadence OK");
