// #2459 the two "up to date" sources of Cloud C3 > Stores > Deployed: the registry digest of an image tag and the home-manager revision a VM runs
// against the commits main made to its paths since. Injected transports, no network. Usage: node test-deploy-truth.ts (exit 0 = PASS)
import assert from "node:assert/strict";
import { hmDeploys, registryDigest, tfVms, type Fetch } from "./code/shared/libs/deploy-truth.ts";
import { parseProbe } from "./code/shared/libs/fleet-resources.ts";

let n = 0;
const t = async (name: string, fn: () => void | Promise<void>) => { await fn(); n++; console.log(`ok - ${name}`); };
const D = "sha256:" + "a".repeat(64);
const res = (ok: boolean, body: unknown, digest: string | null = null) => ({ ok, status: ok ? 200 : 401, headers: { get: () => digest }, json: async () => body });

await t("probe: each container's image digest, the OS, the home-manager generation and the images on the host", () => {
  const out = [
    "===PS===", "web|running|ghcr.io/o/web:latest|1B (virtual 2MB)|Up 1 hour", "===STATS===", "===MNT===", "/web|", "===VOL===",
    "===OS===", "Ubuntu 24.04 LTS", "Linux 6.8.0 aarch64", "3600.5",
    "===HM===", "home-manager-42-link", "1700000000",
    "===INSP===", "/web|sha256:img1|ghcr.io/o/web:latest",
    "===IMG===", `sha256:img1|ghcr.io/o/web|latest|${D}`, "sha256:img2|ghcr.io/o/zap|latest|<none>", "===END===",
  ].join("\n");
  const r = parseProbe("vm", "vm", out, new Set(), "x");
  assert.equal(r.containers[0].running_digest, D);
  assert.deepEqual([r.os_release, r.uname, r.uptime_s, r.hm_generation, r.hm_activated_at], ["Ubuntu 24.04 LTS", "Linux 6.8.0 aarch64", 3600, 42, 1700000000]);
  assert.deepEqual(r.images, ["ghcr.io/o/web:latest", "ghcr.io/o/zap:latest"]);
  const none = parseProbe("vm", "vm", "===PS===\n===STATS===\n===END===", new Set(), "x");
  assert.equal(none.hm_generation, null); assert.equal(none.os_release, null);
});

await t("registry: the digest of a ghcr tag; a refusal and a third-party image claim none", async () => {
  const asked: string[] = [];
  const ok: Fetch = async (url) => { asked.push(url); return url.includes("/token") ? res(true, { token: "x" }) : res(true, {}, D); };
  assert.deepEqual(await registryDigest("ghcr.io/o/web:v2", ok), { digest: D, note: null });
  assert.ok(asked[1].endsWith("/v2/o/web/manifests/v2"));
  const no: Fetch = async () => res(false, {});
  assert.equal((await registryDigest("ghcr.io/o/web", no)).digest, null);
  assert.match((await registryDigest("ghcr.io/o/web", no)).note!, /401/);
  assert.equal((await registryDigest("postgres:16", ok)).digest, null);
});

const A = "1".repeat(40), B = "2".repeat(40);
const gh = (newer: any[]) => async (path: string) => {
  if (path.includes("/workflows/")) return { workflow_runs: [{ id: 9, run_number: 90, status: "completed", html_url: "u", updated_at: "2026-01-02T00:00:00Z" }] };
  if (path.includes("/jobs")) return { jobs: [{ id: 5, name: "oci-apps", completed_at: "2026-01-02T00:00:00Z" }] };
  if (path.includes("/annotations")) return [{ message: `hm-deployed-source oci-apps ${A}` }];
  if (path.endsWith(`/commits/${A}`)) return { commit: { committer: { date: "2026-01-01T00:00:00Z" } } };
  return path.includes("nixhm-sudo-oci-apps") ? newer : [];
};

await t("home-manager: the deployed revision, current when main changed nothing of the VM's paths, behind when it did", async () => {
  const cur = (await hmDeploys(["oci-apps", "gcp-proxy"], gh([{ sha: A, commit: { committer: { date: "2026-01-01T00:00:00Z" } } }]))) ;
  assert.deepEqual([cur["oci-apps"].deployed_sha, cur["oci-apps"].run_number, cur["oci-apps"].behind_commits, cur["oci-apps"].latest_sha], [A, 90, 0, A]);
  assert.equal(cur["gcp-proxy"].deployed_sha, null); assert.match(cur["gcp-proxy"].note!, /no successful/);
  const old = (await hmDeploys(["oci-apps"], gh([{ sha: B, commit: { committer: { date: "2026-01-03T00:00:00Z" } } }])))["oci-apps"];
  assert.deepEqual([old.behind_commits, old.latest_sha, old.behind_since], [1, B, Date.parse("2026-01-03T00:00:00Z") / 1000]);
  const down = (await hmDeploys(["oci-apps"], async () => { throw new Error("github 403"); }))["oci-apps"];
  assert.match(down.note!, /403/); assert.equal(down.behind_commits, null);
});
await t("home-manager: a run that skipped the VM costs no annotation read", async () => {
  const asked: string[] = [];
  const base = gh([]);
  const skipped = async (path: string) => { asked.push(path); return path.includes("/jobs") ? { jobs: [{ id: 5, name: "oci-apps", steps: [{ name: "Ship", conclusion: "skipped" }] }] } : base(path); };
  assert.equal((await hmDeploys(["oci-apps"], skipped))["oci-apps"].deployed_sha, null);
  assert.ok(!asked.some((p) => p.includes("/annotations")));
});
await t("terraform: the declared image and the provider's last apply; no image and no instance are not invented", async () => {
  const raw = async (file: string) => ({ instances: file.includes("gcloud") ? [{ alias: "gcp-proxy", image: "fedora-42" }] : [{ alias: "oci-apps", image_id: "ocid1.image.x" }] });
  const commits = async (path: string) => [{ html_url: path.includes("vps_oci") ? "o" : "g", commit: { committer: { date: "2026-01-01T00:00:00Z" } } }];
  const r = await tfVms(["oci-apps", "gcp-proxy", "gone"], commits, raw);
  assert.deepEqual([r["gcp-proxy"].image, r["gcp-proxy"].url, r["oci-apps"].image, r["oci-apps"].url], ["fedora-42", "g", null, "o"]);
  assert.equal(r["oci-apps"].applied_at, Date.parse("2026-01-01T00:00:00Z") / 1000);
  assert.deepEqual([r.gone.provider, r.gone.applied_at], [null, null]); assert.match(r.gone.note!, /no Terraform instance/);
  const down = await tfVms(["oci-apps"], async () => { throw new Error("github 403"); }, raw);
  assert.equal(down["oci-apps"].applied_at, null); assert.match(down["oci-apps"].note!, /403/);
});
console.log(`PASS ${n}`);
