/**
 * #2309 version preflight: the build installed on the phone against the build the fleet published, per constellation app.
 * Published = the newest run of the public build-history log that carries a version (a publish), the same source the SuperApp's
 * VersionPreflight reads. Pure (no imports, the network is injected), so the dependency-free tester runs it.
 */
export const HISTORY = "https://raw.githubusercontent.com/diegonmarcos/cloudy_db_infra-ops-obsv_configs-sync/main/build-history/v1";
export const FLEET = "https://raw.githubusercontent.com/diegonmarcos/cloudy-u-android/main/aa_cloud-superapp/data/constellation-fleet.json";

export type Build = { name: string; code: number | null };
export type Verdict = "CURRENT" | "STALE BUILD" | "UNKNOWN";
export type GetText = (url: string) => Promise<string>;

/** The installed build from any `system/info` answer: an app's own (versionName/versionCode), the SuperApp's (version/vc), the mesh meta (version). */
export function parseInstalled(body: string): Build | null {
  try {
    const o = JSON.parse(body);
    const name = String(o.versionName ?? o.version ?? "");
    const code = Number(o.versionCode ?? o.vc);
    return name || code > 0 ? { name, code: code > 0 ? code : null } : null;
  } catch {
    return null;
  }
}

/** "0.3.30872549 (sha-693bf875)" -> [0, 3, 30872549]; null when it is not the fleet's version shape. */
function parts(name: string): number[] | null {
  const m = name.match(/^(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** By versionCode when both sides have one, else by versionName (the mesh meta carries the name only). Newer than published is CURRENT. */
export function verdict(installed: Build | null, published: Build | null): Verdict {
  if (!installed || !published) return "UNKNOWN";
  if (installed.code && published.code) return installed.code < published.code ? "STALE BUILD" : "CURRENT";
  const a = parts(installed.name), b = parts(published.name);
  if (!a || !b) return "UNKNOWN";
  const i = a.findIndex((x, k) => x !== b[k]);
  return i >= 0 && a[i] < b[i] ? "STALE BUILD" : "CURRENT";
}

const show = (b: Build | null) => (b ? `${b.name || "?"}${b.code ? ` (${b.code})` : ""}` : "unknown");

export function line(app: string, installed: Build | null, published: Build | null): string {
  return `${verdict(installed, published)}: ${app} installed ${show(installed)}, published ${show(published)}`;
}

const TTL_MS = 5 * 60_000;
const cache = new Map<string, { at: number; value: Promise<string> }>();

function cached(url: string, get: GetText): Promise<string> {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const value = get(url);
  cache.set(url, { at: Date.now(), value });
  value.catch(() => cache.delete(url));
  return value;
}

/** applicationId -> fleet id, from the fleet manifest. */
export async function fleetIds(get: GetText): Promise<Map<string, string>> {
  const doc = JSON.parse(await cached(FLEET, get));
  const m = new Map<string, string>();
  for (const a of doc.apps ?? []) for (const p of [a.package, a.alt_id]) if (p) m.set(p, a.id);
  return m;
}

const built = (e: { version_name?: string | null; version_code?: number | null } | undefined): Build | null =>
  e?.version_code ? { name: e.version_name ?? "", code: e.version_code } : null;

/** The newest published build of one app, or null when the log records none. The index's latest run may publish nothing, so the log is read then. */
export async function published(id: string, get: GetText): Promise<Build | null> {
  const app = JSON.parse(await cached(`${HISTORY}/index.json`, get)).apps?.[id];
  if (!app) return null;
  const latest = built(app.latest);
  if (latest) return latest;
  for (const year of [...(app.years ?? [])].sort().reverse()) {
    let best: Build | null = null;
    for (const l of (await cached(`${HISTORY}/apps/${id}/${year}.jsonl`, get)).split("\n")) {
      if (!l.trim()) continue;
      const b = built(JSON.parse(l));
      if (b && b.code! > (best?.code ?? 0)) best = b;
    }
    if (best) return best;
  }
  return null;
}

export const getText: GetText = async (url) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(8_000) });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.text();
};
