// #1978 report routes for the X-ray engines: GET /reports/data/:family serves only report families (fixed ones and
// cloud_xray_{vm,service,device}_<name>), POST /reports/run turns xray-vm / xray-service plus a plain subject into the one
// `report` input (`xray-vm:<id>`), refuses a subject on a plain kind and any non-plain subject, and the wiring in routes/reports.ts
// uses these helpers (read from source). No network, no server.
// Usage: node test-reports-xray.ts   (exit 0 = PASS)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FIXED_FAMILIES, SUBJECT_RE, XRAY_KINDS, dataFamilyOk, dataPath, reportInput } from "./code/shared/libs/reports-data.ts";

let n = 0;
const t = (name: string, fn: () => void) => { fn(); n++; console.log(`ok - ${name}`); };
const src = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const KINDS = ["all", "daily", "daily-mail", "mail", "url", "sec-network", "sec-data"];

t("data families: the fixed ones and the per-subject X-ray ones, nothing else", () => {
  for (const f of FIXED_FAMILIES) assert.equal(dataFamilyOk(f), true, f);
  for (const f of ["cloud_xray_vm_oci-apps", "cloud_xray_service_cloud-me_api.v2", "cloud_xray_device_SamsungA37", "cloud_health_layers", "cloud_xray_full"])
    assert.equal(dataFamilyOk(f), true, f);
  for (const f of ["", "cloud_xray_vm_", "cloud_xray_vm_a/b", "cloud_xray_vm_..", "cloud_xray_vm_a..b", "cloud_xray_host_x", "secrets", "../cloud_xray_full",
    "cloud_xray_full.json", "cloud_health_daily ", "cloud_xray_vm_" + "a".repeat(65), "Cloud_xray_full", "xcloud_xray_full"])
    assert.equal(dataFamilyOk(f), false, JSON.stringify(f));
  assert.equal(dataFamilyOk("cloud_xray_vm_" + "a".repeat(64)), true, "64 is the longest name");
});

t("data path: <base>/<family>.json", () => {
  assert.equal(dataPath("y_old/reports/dist", "cloud_xray_full"), "y_old/reports/dist/cloud_xray_full.json");
});

t("run input: plain kinds unchanged, no subject allowed", () => {
  for (const k of KINDS) assert.deepEqual(reportInput(KINDS, k), { input: k });
  assert.deepEqual(reportInput(KINDS, "daily", ""), { input: "daily" });
  assert.ok("error" in reportInput(KINDS, "daily", "oci-apps"));
  assert.ok("error" in reportInput(KINDS, "cloud"));
  assert.ok("error" in reportInput(KINDS, "xray"));
});

t("run input: xray kinds carry their subject as kind:subject", () => {
  assert.deepEqual(reportInput(KINDS, "xray-vm", "oci-apps"), { input: "xray-vm:oci-apps" });
  assert.deepEqual(reportInput(KINDS, "xray-service", " cloud-me_api.v2 "), { input: "xray-service:cloud-me_api.v2" });
  assert.deepEqual(reportInput(KINDS, "xray-full"), { input: "xray-full" });
  assert.deepEqual(reportInput(KINDS, "xray-full", "fleet"), { input: "xray-full" }, "the app sends fleet as the full subject");
  assert.ok("error" in reportInput(KINDS, "xray-full", "oci-apps"));
  for (const bad of [undefined, "", "a b", "a;b", "$(id)", "a/b", "..", "a..b", "x".repeat(65)])
    for (const k of ["xray-vm", "xray-service"]) assert.ok("error" in reportInput(KINDS, k, bad), `${k} ${JSON.stringify(bad)}`);
  assert.deepEqual([...XRAY_KINDS], ["xray-full", "xray-vm", "xray-service"]);
  assert.equal(SUBJECT_RE.test("x".repeat(64)), true);
});

t("wiring: the routes use the helpers, the data route is proxied with the token, families include the X-ray ones", () => {
  const r = src("./code/api/routes/reports.ts");
  assert.match(r, /from "\.\.\/\.\.\/shared\/libs\/reports-data\.js"/);
  assert.match(r, /"\/reports\/data\/:family"/);
  assert.match(r, /if \(!dataFamilyOk\(family\)\)\s*return reply\.code\(400\)/);
  assert.match(r, /readReportBody\(DATA_REPO, dataPath\(DATA_PATH, family\), viaProxy, viaGitHub\(process\.env\.GITHUB_TOKEN\)\)/);   // #1978 git-proxy-api first, GitHub with the token as the fallback
  assert.match(r, /application\/vnd\.github\.raw\+json/);
  assert.match(r, /NOT_FOUND: \$\{family\} is not published yet/);
  assert.match(r, /const planned = reportInput\(REPORT_KINDS, report, req\.body\?\.subject\)/);
  assert.match(r, /inputs: \{ report: planned\.input \}/);
  assert.match(r, /enum: \[\.\.\.REPORT_KINDS, \.\.\.XRAY_KINDS\]/);
  for (const f of ["cloud_health_daily", "cloud_mail_full", "cloud_sec_data", "cloud_sec_network", "cloud_url_health", "cloud_health_layers", "cloud_xray_full"])
    assert.ok(r.includes(`"${f}",`), `REPORT_FAMILIES keeps ${f}`);
  // add-only: every earlier route stays
  for (const p of ['"/reports/runners"', '"/reports/status"', '"/reports/runs"', '"/reports/runs/:id"', '"/reports/run"']) assert.ok(r.includes(p), p);
});

console.log(`PASS test-reports-xray (${n} checks)`);
