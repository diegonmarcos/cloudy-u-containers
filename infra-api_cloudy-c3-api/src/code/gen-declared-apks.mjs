// Regenerates api/declared-apks.json (the APK half of the per-app log route's declaration) from the
// constellation fleet manifest of cloud-u-android: node gen-declared-apks.mjs <constellation-fleet.json> [<cloudy-u-android root>]
// The container half is read at runtime from the containers manifest (_cloud-data-consolidated.json services).
// #2119 with the cloudy-u-android root as second argument, every apk also carries what the alert channel catalogue
// (gen-alert-channels.ts) probes: `dir` (the app's folder, from repo_url), `release_url` (its newest published asset)
// and `backends` (each id of the app's build.json configs_pages.about.backends resolved through
// aa_cloud-superapp/data/fleet-endpoints.json::fleet_endpoints.services to its mesh health URL; an id the declaration does not
// resolve is kept with url null and a reason, never dropped).
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
const src = process.argv[2];
const root = process.argv[3];
if (!src) { console.error("usage: node gen-declared-apks.mjs <constellation-fleet.json> [<cloudy-u-android root>]"); process.exit(2); }
const fleet = JSON.parse(readFileSync(src, "utf8"));

const readJson = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };
const endpoints = new Map();
if (root) {
  for (const s of readJson(join(root, "aa_cloud-superapp/data/fleet-endpoints.json"))?.fleet_endpoints?.services ?? []) {
    if (!s?.id) continue;
    endpoints.set(s.id, s.mesh_dns && s.mesh_port ? `${s.mesh_scheme ?? "http"}://${s.mesh_dns}:${s.mesh_port}${s.health ?? "/"}` : null);
  }
}
const dirOf = (a) => (a.repo_url ?? "").match(/\/tree\/[^/]+\/(.+)$/)?.[1] ?? null;

const apks = (fleet.apps ?? []).filter((a) => a.label && a.package)
  .map((a) => {
    const base = { label: a.label, package: a.package };
    if (!root) return base;
    const dir = dirOf(a);
    const about = dir && existsSync(join(root, dir, "build.json")) ? readJson(join(root, dir, "build.json"))?.configs_pages?.about : null;
    const backends = (about?.backends ?? []).filter((b) => b?.id).map((b) => {
      const url = endpoints.get(b.id);
      return url ? { id: b.id, url } : { id: b.id, url: null, why: endpoints.has(b.id) ? "fleet_endpoints entry has no mesh address" : "not in the declared fleet_endpoints" };
    });
    return { ...base, dir, release_url: a.release_url ?? null, backends };
  })
  .sort((x, y) => x.label.localeCompare(y.label));
// #2495 a retired app keeps its entry (its alert channel and log name never disappear), now describing the app that took its pages:
// that app's package and folder, no release asset to probe, `retired` so phone views and alert probes skip it. Source: the Store's
// retired list; it wins over a fleet manifest that still lists the app, and an entry retired once stays retired.
const retiredList = root ? readJson(join(root, "ab_cloud-libs-shared/libs/appstore/src/main/assets/appstore-retired-apps.json"))?.apps ?? [] : [];
for (const a of apks) if (retiredList.some((r) => r.package === a.package)) Object.assign(a, { release_url: null, retired: true });
const previous = readJson(new URL("./api/declared-apks.json", import.meta.url))?.apks ?? [];
for (const old of previous) {
  const r = retiredList.find((x) => x.external_id === old.label || x.package === old.package);
  if ((!r && !old.retired) || apks.some((a) => a.label === old.label)) continue;
  const dir = (fleet.apps ?? []).filter((a) => a.package === r?.replacement_package).map(dirOf)[0] ?? old.dir;
  apks.push({ label: old.label, package: r?.replacement_package ?? old.package, dir, release_url: null, backends: old.backends ?? [], retired: true });
}
apks.sort((x, y) => x.label.localeCompare(y.label));
writeFileSync(new URL("./api/declared-apks.json", import.meta.url), JSON.stringify({ _generated_from: "aa_cloud-superapp/data/constellation-fleet.json", apks }, null, 2) + "\n");
console.log(`declared-apks.json: ${apks.length} apks`);
