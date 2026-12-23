// #2119 Regenerates api/alert-channels.json (the alert channel catalogue) from the fleet declarations of this repo:
// api/declared-apks.json (the Android apps, generated from cloudy-u-android by gen-declared-apks.mjs), every top-level
// */build.json (websites, Pages sites, web services) and infra-obs_ntfy/build.json (infra topics + alert_channels).
//   node gen-alert-channels.ts           write the catalogue
//   node gen-alert-channels.ts --check   exit 1 when the committed catalogue differs from a fresh generation
import { readFileSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { buildCatalogue, missingChannels, type ServiceDecl } from "./shared/libs/alert-catalogue.ts";

const ROOT = new URL("../../../", import.meta.url);
const OUT = new URL("./api/alert-channels.json", import.meta.url);

export function readInputs() {
  const services: ServiceDecl[] = [];
  for (const dir of readdirSync(ROOT).sort()) {
    if (dir.startsWith(".") || dir.startsWith("_") || dir.startsWith("z_")) continue;
    const p = new URL(`${dir}/build.json`, ROOT);
    if (!existsSync(p)) continue;
    try { services.push({ dir, build: JSON.parse(readFileSync(p, "utf8")) }); } catch { /* an unreadable build.json fails its own repo guards */ }
  }
  const apks = JSON.parse(readFileSync(new URL("./api/declared-apks.json", import.meta.url), "utf8")).apks;
  const ntfy = JSON.parse(readFileSync(new URL("infra-obs_ntfy/build.json", ROOT), "utf8"));
  // the mesh names that have their own DNS row (every other <name>.mesh falls to the zone wildcard, the hub)
  const hk = JSON.parse(readFileSync(new URL("infra-net_hickory-dns/build.json", ROOT), "utf8"));
  const owned = (hk.dns?.records?.["mesh.diegonmarcos.com"] ?? []).map((r: { name: string }) => `${r.name}.mesh.diegonmarcos.com`);
  // #2201 the Cloud C3 layout (notify-policy alert_layout, emitted into build-notify.json) and the declared mesh peers (consolidated
  // native.mesh_peers.peers): both are symlinks into cloudy-t-infra's dist, absent in a stand-alone checkout (no c3 channels then)
  const readOpt = (rel: string) => { const u = new URL(rel, ROOT); try { return existsSync(u) ? JSON.parse(readFileSync(u, "utf8")) : undefined; } catch { return undefined; } };
  const notify = readOpt("infra-obs_ntfy/src/build-notify.json");
  const layout = notify?.alert_layout;
  // #2215 the channel tree (notify-policy chat_tree, emitted beside alert_layout): every row gets its Cloud Chat channel and tree path
  const tree = notify?.chat_tree;
  const peers = readOpt("infra-api_cloudy-c3-api/src/_cloud-data-consolidated.json")?.native?.mesh_peers?.peers;
  return { services, apks, ntfy, owned, layout, peers, tree };
}

export function render(): string {
  return JSON.stringify(buildCatalogue(readInputs()), null, 2) + "\n";
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const inp = readInputs();
  const text = JSON.stringify(buildCatalogue(inp), null, 2) + "\n";
  const miss = missingChannels(JSON.parse(text), inp);
  if (miss.length) { console.error(`alert-channels: ${miss.length} declared target(s) without a channel:\n  ${miss.join("\n  ")}`); process.exit(1); }
  if (process.argv.includes("--check")) {
    const cur = existsSync(OUT) ? readFileSync(OUT, "utf8") : "";
    if (cur !== text) { console.error("alert-channels.json is stale: run node gen-alert-channels.ts and commit it"); process.exit(1); }
    console.log("alert-channels.json up to date");
  } else {
    writeFileSync(OUT, text);
    const c = JSON.parse(text).counts;
    console.log(`alert-channels.json: apps ${c.apps}, websites ${c.websites}, infra ${c.infra}, total ${c.total} ${JSON.stringify(c.by_kind)}`);
  }
}
