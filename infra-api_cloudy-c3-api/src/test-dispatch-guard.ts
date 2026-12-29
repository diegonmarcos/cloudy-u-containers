// POST /workflows/dispatch refuses a publishing-off dispatch.
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { publishingOff } from "./code/shared/libs/dispatch-guard.ts";

assert.deepEqual(publishingOff(undefined), [], "no inputs: the workflow's own defaults");
assert.deepEqual(publishingOff({ create_release: "true", push_oras: "true", services: "x" }), []);
assert.deepEqual(publishingOff({ create_release: "false", push_oras: "" }), ["create_release", "push_oras"]);
assert.deepEqual(publishingOff({ publish: "False", push: "no" }), ["publish", "push"]);
const route = readFileSync(new URL("./code/api/routes/workflows.ts", import.meta.url), "utf8");
assert.ok(route.indexOf("publishingOff(inputs)") > 0 && route.indexOf("publishingOff(inputs)") < route.indexOf("/dispatches`"), "the route checks before it calls GitHub");
console.log("dispatch-guard: ok");
