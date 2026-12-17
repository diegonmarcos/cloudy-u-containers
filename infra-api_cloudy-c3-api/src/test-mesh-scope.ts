// #2166 The c3 API reads `wg show` only from SoT members: vast-ollama and gcp-gpu-embed (not in mesh.json) are not read, a standby member
// (gcp-proxy) is reported as declared, a member the declaration lists is read. Also: the routes exist and no route enrols a peer.
// Usage: node test-mesh-scope.ts   (exit 0 = PASS)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { meshMemberVms } from "./code/shared/libs/mesh-scope.ts";

const cfg = {
  vms: {
    "oci-E2-f_0": { ssh_alias: "oci-mail" }, "oci-E2-f_1": { ssh_alias: "oci-analytics" }, "oci-A1-f_0": { ssh_alias: "oci-apps" },
    "gcp-E2-f_0": { ssh_alias: "gcp-proxy" }, "gcp-L4-e_0": { ssh_alias: "gcp-gpu-embed", status: "retired" }, "vast-RTX-p_0": { ssh_alias: "vast-ollama", status: "retired" },
  },
  native: { wireguard: { peers: [{ name: "oci-mail", role: "spoke" }, { name: "oci-analytics", role: "hub" }, { name: "oci-apps", role: "spoke" }, { name: "gcp-proxy", role: "standby" }] } },
};
const s = meshMemberVms(cfg);
assert.deepEqual(s.members, ["oci-E2-f_0", "oci-E2-f_1", "oci-A1-f_0"], "members are read");
assert.deepEqual(s.standby, ["gcp-E2-f_0"], "standby is declared, not probed");
assert.deepEqual(s.skipped, ["gcp-L4-e_0", "vast-RTX-p_0"], "non-members are never read");
// a non-member without the retired status is still not read (membership is the rule, status only an extra)
const noStatus = { ...cfg, vms: { ...cfg.vms, "vast-RTX-p_0": { ssh_alias: "vast-ollama" } } };
assert.ok(!meshMemberVms(noStatus).members.includes("vast-RTX-p_0"), "membership alone excludes a VM");
assert.deepEqual(meshMemberVms({}).members, [], "no consolidated data reads nothing");
const sec = readFileSync(new URL("./code/api/routes/security.ts", import.meta.url), "utf8");
assert.ok(sec.includes('"/security/wireguard/declared"') && sec.includes('"/security/wireguard/reconcile"'), "declared and reconcile routes exist");
assert.ok(!/app\.(post|put|patch|delete)\(\s*"\/security\/wireguard/.test(sec), "no route mutates the peer set (GET only, no enroll or join)");
assert.ok(sec.includes("meshMemberVms(config)"), "the wireguard read is scoped to members");
console.log("PASS test-mesh-scope");
