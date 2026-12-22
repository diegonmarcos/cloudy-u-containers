// Test (#2133): a declared on-demand container that is stopped is the STATE "stopped (on-demand)", not "missing"/"down",
// and its wake (a start-time change the poller reads as "restart") raises no alert. Real fixture: the embeddings build.json.
//
// Usage: node test-on-demand-health.ts   (exits 0 with PASS)

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { STOPPED_ON_DEMAND, classifyService, onDemandNames, onDemandSet, oneShotSet, shouldAlertEvent, confirmGone } from "./code/shared/libs/health-match.ts";

const emb = JSON.parse(readFileSync(join(dirname(dirname(import.meta.dirname)), "infra-ai_cloudy-ai-embeddings-api", "build.json"), "utf-8"));
const declared = Object.values(emb.containers as Record<string, { container_name: string }>).map((c) => c.container_name);
const od = onDemandNames({ containers: emb.containers });

// the declaration is read from build.json, not hardcoded here
assert.deepEqual(od, ["cloudy-ai-embeddings-api"], "only the model container is on-demand; the front is always on");
assert.ok(declared.includes("cloudy-ai-embeddings-front") && declared.includes("cloudy-ai-embeddings-api"));

// idle: the front runs, the backend is stopped -> service ok, the stopped container listed as a state
let v = classifyService(declared, od, ["cloudy-ai-embeddings-front"]);
assert.equal(v.status, "ok");
assert.deepEqual(v.onDemand, [{ container: "cloudy-ai-embeddings-api", state: STOPPED_ON_DEMAND }]);
assert.equal(STOPPED_ON_DEMAND, "stopped (on-demand)");

// awake: both run -> ok, nothing stopped
v = classifyService(declared, od, ["cloudy-ai-embeddings-front", "cloudy-ai-embeddings-api"]);
assert.equal(v.status, "ok");
assert.deepEqual(v.onDemand, []);

// the front gone is a REAL outage even though the backend is on-demand: missing, not stopped-on-demand
v = classifyService(declared, od, []);
assert.equal(v.status, "missing", "an always-on container absent stays missing");

// a service whose only containers are on-demand and stopped
v = classifyService(["job"], ["job"], []);
assert.equal(v.status, "stopped-on-demand");
assert.equal(v.deployed, false);

// a non on-demand service is unchanged: absent = missing
v = classifyService(["authelia"], [], ["caddy"]);
assert.equal(v.status, "missing");
assert.deepEqual(v.onDemand, []);

// alerts: the wake restart of an on-demand container is silent; the same event on a normal container still alerts;
// OOM and gone alert for everyone
const set = onDemandSet({ "cloudy-ai-embeddings-api": { containers: emb.containers }, other: { containers: { app: { container_name: "other" } } } });
assert.ok(set.has("cloudy-ai-embeddings-api") && !set.has("other") && !set.has("cloudy-ai-embeddings-front"));
assert.equal(shouldAlertEvent("restart", "cloudy-ai-embeddings-api", set), false);
assert.equal(shouldAlertEvent("restart", "other", set), true);
assert.equal(shouldAlertEvent("oom", "cloudy-ai-embeddings-api", set), true);
assert.equal(shouldAlertEvent("gone", "cloudy-ai-embeddings-api", set), true);
assert.equal(shouldAlertEvent("state", "other", set), false);
// #2201 alert audit: a recreate by a deploy is history, a restart-policy crash (count up) alerts
assert.equal(shouldAlertEvent("restart", "other", set, "started again at 2026-12-19T13:57:45Z (was 2026-12-19T13:27:17Z)"), false, "a deploy recreate does not post");
assert.equal(shouldAlertEvent("restart", "other", set, "restart count 2 -> 3"), true, "a crash restart posts");
assert.equal(shouldAlertEvent("oom", "other", set, "OOM killed (exit 137)"), true);
// #2230 a container recreated by a deploy posts nothing; one still absent on the next tick of its VM posts once.
const held = new Map<string, string>();
assert.deepEqual(confirmGone(held, "vm1", new Set(["other"]), new Map([["a", "A"], ["b", "B"]])), []);
assert.deepEqual(confirmGone(held, "vm2", new Set(["x"]), new Map()), [], "another VM's tick confirms nothing");
assert.deepEqual(confirmGone(held, "vm1", new Set(["a"]), new Map()), ["B"]);
assert.deepEqual(confirmGone(held, "vm1", new Set(["a"]), new Map()), [], "posted once");
// #2230 a declared one-shot job (umami-setup) being removed is not an outage; an OOM kill of it still is, and any other container's removal alerts.
const once = oneShotSet({ umami: { containers: { setup: { container_name: "umami-setup", one_shot: true }, app: { container_name: "umami" } } } });
assert.deepEqual([...once], ["umami-setup"]);
assert.equal(shouldAlertEvent("gone", "umami-setup", set, "no longer listed on oci-apps (was created)", once), false);
assert.equal(shouldAlertEvent("oom", "umami-setup", set, undefined, once), true);
assert.equal(shouldAlertEvent("gone", "umami", set, undefined, once), true);

console.log("PASS: on-demand health states and alert rules");
