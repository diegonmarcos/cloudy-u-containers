// #2404 the logic of the fleet maintenance tools. Pure and import-free: every effect (ssh, oci, fetch, audit) is injected, so
// test-fleet-maint.mts runs it against fakes. Declaration (names, params, constants): decl.json.

export interface Run { ok: boolean; stdout: string; stderr: string }
export interface Deps {
  decl: any;
  env: Record<string, string | undefined>;
  topology: () => any; // _cloud-data-consolidated.json: {services, vms}
  vm: (nameOrAlias: string) => { id: string; alias: string };
  ssh: (vm: string, command: string, timeoutMs: number) => Promise<Run>;
  oci: (args: string[]) => Promise<Run>;
  fetch: (url: string, init?: any) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;
  audit: (tool: string, target: string, result: string, source: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const RUNNING = new Set(["running", "restarting", "paused"]);
// oci-apps puts the nix profile's busybox df/du first on a non-interactive PATH (no df -x, no du -B): system tools first.
const SYSTEM_PATH = "PATH=/usr/bin:/bin:$PATH";
const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

// ── secrets never leave ──────────────────────────────────────────────────────────────────────────────
/** Replaces every secret-looking env value (and the Gitea basic-auth form) in any text that leaves a tool. */
export function scrub(text: string, env: Record<string, string | undefined>): string {
  const secrets: string[] = [];
  for (const [k, v] of Object.entries(env)) if (v && v.length >= 6 && /(TOKEN|PASSWORD|SECRET|_KEY|PEM|BEARER)/.test(k)) secrets.push(v);
  if (env.GITEA_ADMIN_PASSWORD) secrets.push(Buffer.from(`${env.GITEA_ADMIN_USER}:${env.GITEA_ADMIN_PASSWORD}`).toString("base64"));
  let out = text;
  for (const s of secrets.sort((a, b) => b.length - a.length)) out = out.split(s).join("***");
  return out;
}

export function callerOf(extra: any): string {
  const h = extra?.requestInfo?.headers ?? {};
  return String(h["remote-user"] ?? h["x-forwarded-for"] ?? h["user-agent"] ?? extra?.sessionId ?? "mcp").slice(0, 120);
}

function sections(out: string): Record<string, string[]> {
  const s: Record<string, string[]> = {};
  let cur = "";
  for (const line of out.split("\n")) {
    const m = line.match(/^@@([A-Z_]+)$/);
    if (m) { cur = m[1]; s[cur] = []; } else if (cur && line.trim()) s[cur].push(line);
  }
  return s;
}

// ── declared state ───────────────────────────────────────────────────────────────────────────────────
export interface Declared { containers: Set<string>; images: Set<string>; keepImages: Set<string>; stoppedOk: Set<string> }
const withTag = (ref: string) => (!ref || ref.includes("@") || /:[^/]*$/.test(ref) ? ref : `${ref}:latest`);

export function declaredFor(topology: any, vmId: string): Declared {
  const d: Declared = { containers: new Set(), images: new Set(), keepImages: new Set(), stoppedOk: new Set() };
  for (const [name, svc] of Object.entries<any>(topology?.services ?? {})) {
    if (svc?.enabled === false || (svc?.vm !== vmId && svc?.vm !== "all")) continue;
    const rows = Object.values<any>(svc.containers ?? {}).filter((c) => c && typeof c === "object");
    let names: string[] = rows.map((c) => c.container_name).filter(Boolean);
    if (!names.length) names = (svc.container_names ?? []).length ? svc.container_names : [name];
    for (const n of [...names, ...(svc.compose?.containers ?? [])]) d.containers.add(n);
    for (const c of rows) if (c.image) { d.images.add(withTag(c.image)); if (svc.on_demand) d.keepImages.add(withTag(c.image)); }
    if (svc.on_demand) for (const n of names) d.stoppedOk.add(n);
  }
  for (const i of topology?.vms?.[vmId]?.image_gc?.job_images ?? []) d.keepImages.add(withTag(i));
  return d;
}

// ── images ───────────────────────────────────────────────────────────────────────────────────────────
export const IMAGES_SCRIPT = `set -euo pipefail
echo @@TAGS
docker image ls --no-trunc --format '{{.Repository}}\t{{.Tag}}\t{{.ID}}'
echo @@META
docker image ls -q --no-trunc | sort -u | xargs -r docker image inspect --format '{{.Id}}\t{{.Size}}\t{{.Created}}'
echo @@PS
docker ps -aq --no-trunc | xargs -r docker inspect --format '{{.Name}}\t{{.State.Status}}\t{{.Image}}\t{{.Config.Image}}'
echo @@END`;

export interface Image { id: string; tags: string[]; size_bytes: number; created: string; running: string[]; stopped: string[] }

export function parseImages(out: string): { images: Image[] } {
  const s = sections(out);
  // a cut or failed listing must never read as "nothing uses this image"
  if (!s.TAGS || !s.META || !s.PS || !s.END) throw new Error("incomplete image listing from the VM; nothing was changed");
  const by = new Map<string, Image>();
  for (const l of s.META) {
    const [id, size, created] = l.split("\t");
    by.set(id, { id, tags: [], size_bytes: Number(size) || 0, created, running: [], stopped: [] });
  }
  for (const l of s.TAGS) {
    const [repo, tag, id] = l.split("\t");
    const img = by.get(id);
    if (img && repo !== "<none>" && tag !== "<none>") img.tags.push(`${repo}:${tag}`);
  }
  for (const l of s.PS) {
    const [name, status, id] = l.split("\t");
    const img = by.get(id);
    if (img) (RUNNING.has(status) ? img.running : img.stopped).push(name.replace(/^\//, ""));
  }
  return { images: [...by.values()].sort((a, b) => b.size_bytes - a.size_bytes) };
}

export interface Plan { remove: (Image & { force: boolean })[]; kept: { id: string; tags: string[]; reason: string }[] }

export function planPrune(images: Image[], d: Declared, keep: "running" | "declared", includeStoppedDeclared: boolean): Plan {
  const plan: Plan = { remove: [], kept: [] };
  for (const img of images) {
    const declaredStopped = img.stopped.filter((n) => d.containers.has(n));
    let reason = "";
    if (img.running.length) reason = `used by running ${img.running.join(",")}`;
    else if (img.tags.some((t) => d.keepImages.has(t))) reason = "declared job or on-demand image";
    else if (img.stopped.some((n) => d.stoppedOk.has(n))) reason = "on-demand service";
    else if (declaredStopped.length && !includeStoppedDeclared) reason = `declared service stopped: ${declaredStopped.join(",")}`;
    else if (keep === "declared" && !declaredStopped.length && img.tags.some((t) => d.images.has(t))) reason = "image of a declared service";
    if (reason) plan.kept.push({ id: img.id, tags: img.tags, reason });
    else plan.remove.push({ ...img, force: img.stopped.length > 0 });
  }
  return plan;
}

/** Removal by tag without -f; -f only for an image held by stopped containers, after re-checking that nothing running uses it. */
export function removalScript(remove: Plan["remove"]): string {
  const lines = [`free() { df -PB1 /var/lib/docker 2>/dev/null | awk 'NR==2{print $4}'; }`, `echo "@@BEFORE"; free`, `echo "@@RESULT"`];
  for (const img of remove) {
    const refs = img.tags.length ? img.tags : [img.id];
    const rm = refs.map((r) => `docker rmi ${img.force ? "-f " : ""}${q(r)} >/dev/null 2>&1`).join(" && ");
    const guard = img.force
      ? `if docker ps -q --no-trunc | xargs -r docker inspect --format '{{.Image}}' | grep -qxF ${q(img.id)}; then echo "failed ${img.id} now-running"; else ${rm} && echo "removed ${img.id}" || echo "failed ${img.id} refused"; fi`
      : `{ ${rm}; } && echo "removed ${img.id}" || echo "failed ${img.id} refused"`;
    lines.push(guard);
  }
  lines.push(`echo "@@AFTER"; free`);
  return lines.join("\n");
}

// ── runner disk preflight: the Ship's formula (cloudy-t-infra cloud-ship-disk-headroom.sh ship_runner_preflight) ──
export interface Preflight { SHIP_OS_RESERVE_GB: number; SHIP_BURST_GB: number; SHIP_BURST_SAMPLES: number; SHIP_BURST_MARGIN_GB: number }

export function runnerPreflight(totalMib: number, freeMib: number, bursts: string[], c: Preflight) {
  let base = totalMib - c.SHIP_OS_RESERVE_GB * 1024;
  if (base <= 0) base = totalMib;
  const reserve = Math.floor((base * 5 + 99) / 100);
  let n = 0, max = 0, sm = 0, s = 0;
  for (const line of bursts) {
    const first = line.trim().split(/\s+/)[0] ?? "";
    if (!/^[0-9]+$/.test(first)) continue;
    const v = Number(first), imp = / kind=import/.test(line);
    if (!imp) n++;
    if (v > max) max = v;
    if (/ era=split/.test(line)) { if (v > sm) sm = v; if (/ vm=oci-apps /.test(line) && !imp) s++; }
  }
  if (s >= c.SHIP_BURST_SAMPLES) max = sm;
  const warnOnly = n < c.SHIP_BURST_SAMPLES;
  if (warnOnly && max < c.SHIP_BURST_GB * 1024) max = c.SHIP_BURST_GB * 1024;
  const need = reserve + max + c.SHIP_BURST_MARGIN_GB * 1024;
  return {
    verdict: freeMib >= need ? "pass" : warnOnly ? "warn-only" : "refuse",
    free_mib: freeMib, need_mib: need, reserve_mib: reserve, burst_mib: max, margin_mib: c.SHIP_BURST_MARGIN_GB * 1024, jobs_measured: n,
  };
}

export function preflightConstants(shipYml: string, fallback: Preflight): Preflight & { source: string } {
  const out: any = { ...fallback };
  let found = 0;
  for (const k of Object.keys(fallback)) {
    const m = shipYml.match(new RegExp(`\\b${k}:\\s*"?([0-9]+)`));
    if (m) { out[k] = Number(m[1]); found++; }
  }
  return { ...out, source: found === Object.keys(fallback).length ? "ship.yml" : "declared fallback" };
}

// ── handlers ─────────────────────────────────────────────────────────────────────────────────────────
export function createHandlers(deps: Deps) {
  const env = deps.env, decl = deps.decl, ship = decl.ship;

  const run = async (tool: string, target: string, extra: unknown, fn: () => Promise<unknown>) => {
    const caller = callerOf(extra);
    try {
      const out = await fn();
      deps.audit(tool, scrub(target, env), "ok", caller);
      return { content: [{ type: "text" as const, text: scrub(JSON.stringify(out, null, 1), env) }] };
    } catch (e) {
      const msg = scrub(e instanceof Error ? e.message : String(e), env).slice(0, 600);
      deps.audit(tool, scrub(target, env), `error: ${msg.slice(0, 120)}`, caller);
      return { content: [{ type: "text" as const, text: `ERROR: ${msg}` }], isError: true as const };
    }
  };

  const onVm = async (alias: string, script: string, timeout: number) => {
    const r = await deps.ssh(alias, script, timeout);
    if (!r.ok) throw new Error(`ssh ${alias} failed: ${(r.stderr || r.stdout).trim().slice(-300)}`);
    return r.stdout;
  };

  const github = async (path: string, init: any = {}) => {
    if (!env.GITHUB_TOKEN) throw new Error("GITHUB_TOKEN is not set in this service");
    const r = await deps.fetch(`https://api.github.com/repos/${ship.repo}/${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: init.accept ?? "application/vnd.github+json", "User-Agent": "c3-infra-mcp", "X-GitHub-Api-Version": "2022-11-28" },
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`GitHub ${path.split("?")[0]}: HTTP ${r.status} ${text.slice(0, 200)}`);
    return text;
  };

  const listImages = async (alias: string) => parseImages(await onVm(alias, IMAGES_SCRIPT, 120_000)).images;

  return {
    images: (a: { vm: string }, extra?: unknown) => run("docker.images", a.vm, extra, async () => {
      const { id, alias } = deps.vm(a.vm);
      const d = declaredFor(deps.topology(), id);
      const images = await listImages(alias);
      return { vm: alias, count: images.length, total_size_bytes: images.reduce((n, i) => n + i.size_bytes, 0), images: images.map((i) => ({ ...i, declared: [...i.running, ...i.stopped].some((c) => d.containers.has(c)) || i.tags.some((t) => d.images.has(t)) })) };
    }),

    prune: (a: { vm: string; dry_run?: boolean; keep?: "running" | "declared"; include_stopped_declared?: boolean }, extra?: unknown) => {
      const dry = a.dry_run !== false, keep = a.keep ?? "running";
      return run("docker.prune", `${a.vm} keep=${keep} dry_run=${dry} include_stopped_declared=${!!a.include_stopped_declared}`, extra, async () => {
        const { id, alias } = deps.vm(a.vm);
        const d = declaredFor(deps.topology(), id);
        if (!d.containers.size) throw new Error(`no declared containers for ${alias}: the declaration is missing or unreadable; nothing was changed`);
        const plan = planPrune(await listImages(alias), d, keep, !!a.include_stopped_declared);
        const base = {
          vm: alias, keep, dry_run: dry,
          remove: plan.remove.map((i) => ({ id: i.id, tags: i.tags, size_bytes: i.size_bytes, stopped_containers: i.stopped })),
          size_of_removals_bytes: plan.remove.reduce((n, i) => n + i.size_bytes, 0), kept: plan.kept,
        };
        if (dry || !plan.remove.length) return { ...base, freed_bytes: 0 };
        const s = sections(await onVm(alias, removalScript(plan.remove), 600_000));
        const res = (s.RESULT ?? []).map((l) => l.split(" "));
        return {
          ...base,
          removed: res.filter((r) => r[0] === "removed").map((r) => r[1]),
          failed: res.filter((r) => r[0] === "failed").map((r) => ({ id: r[1], why: r[2] })),
          freed_bytes: Math.max(0, Number(s.AFTER?.[0] ?? 0) - Number(s.BEFORE?.[0] ?? 0)),
        };
      });
    },

    drift: (a: { vm: string }, extra?: unknown) => run("containers.drift", a.vm, extra, async () => {
      const { id, alias } = deps.vm(a.vm);
      const d = declaredFor(deps.topology(), id);
      const s = sections(await onVm(alias, `set -euo pipefail\necho @@PS\ndocker ps -a --format '{{.Names}}\t{{.State}}\t{{.Status}}'\necho @@END`, 60_000));
      if (!s.PS || !s.END) throw new Error("incomplete container listing from the VM");
      const live = s.PS.map((l) => { const [name, state, status] = l.split("\t"); return { name, state, status }; });
      const names = new Set(live.map((c) => c.name));
      return {
        vm: alias, declared_count: d.containers.size, live_count: live.length,
        live_not_declared: live.filter((c) => !d.containers.has(c.name)).sort((x, y) => x.name.localeCompare(y.name)),
        declared_not_live: [...d.containers].filter((n) => !names.has(n)).sort(),
        stopped: live.filter((c) => !RUNNING.has(c.state)).map((c) => ({ ...c, declared: d.containers.has(c.name) })),
      };
    }),

    disk: (a: { vm: string }, extra?: unknown) => run("disk.report", a.vm, extra, async () => {
      const { id, alias } = deps.vm(a.vm);
      const roots = (decl.data_roots as string[]).map(q).join(" ");
      // every du runs at once and is cut at du_timeout_s, and the preflight inputs are read while it runs: an MCP
      // client gives up on a call after 60 s
      const preflight = (async () => {
        let yml = "";
        try { yml = await github(`contents/.github/workflows/${ship.workflow}`, { accept: "application/vnd.github.raw+json" }); } catch { /* the declared fallback, named in the output */ }
        const c = preflightConstants(yml, ship.preflight);
        const host = deps.vm(ship.runner_host).alias;
        const h = sections(await onVm(host, `echo @@DF
df -Pm / | awk 'NR==2{print $2" "$4}'
echo @@BURSTS
sudo -n cat ${q(ship.burst_record)} || echo unreadable
echo @@END`, 60_000));
        return { c, h, host };
      })();
      preflight.catch(() => {});
      const s = sections(await onVm(alias, `${SYSTEM_PATH}
t=$(mktemp -d); trap 'rm -rf "$t"' EXIT
i=0
for r in ${roots}; do sudo -n test -d "$r" || continue; i=$((i+1)); ( echo "root $r"; o=$(timeout ${decl.du_timeout_s} sudo -n du -x -B1 --max-depth=1 "$r" 2>/dev/null) || echo "incomplete $r"; printf '%s' "$o" | sort -rn | head -11; echo ) > "$t/$i" & done
( timeout ${decl.du_timeout_s} docker system df 2>&1 || echo "docker system df did not answer in ${decl.du_timeout_s} s" ) > "$t/docker" &
wait
echo @@DF
df -PB1 -x tmpfs -x devtmpfs -x overlay -x squashfs
echo @@ROOTK
df -Pk / | awk 'NR==2{print $4}'
echo @@DOCKER
cat "$t/docker"
echo @@DIRS
for n in $(seq 1 $i); do cat "$t/$n"; done
echo @@END`, 45_000));
      const { c, h, host } = await preflight;
      if (!s.END) throw new Error("incomplete disk report from the VM");
      const dirs: Record<string, { path: string; bytes: number }[]> = {};
      const incomplete: string[] = [];
      let root = "";
      for (const l of s.DIRS ?? []) {
        if (l.startsWith("root ")) { root = l.slice(5); dirs[root] = []; }
        else if (l.startsWith("incomplete ")) incomplete.push(l.slice(11));
        else { const [bytes, path] = l.split("\t"); if (path && path !== root) dirs[root]?.push({ path, bytes: Number(bytes) }); }
      }

      const [total, free] = (h.DF?.[0] ?? "").split(" ").map(Number);
      const unreadable = !h.END || !total || !Number.isFinite(free) || (h.BURSTS ?? []).includes("unreadable");
      const freeGb = Math.floor(Number(s.ROOTK?.[0] ?? NaN) / 1048576);
      const floor = Number(deps.topology()?.vms?.[id]?.gha?.min_free_gb ?? 5);
      return {
        vm: alias,
        df: (s.DF ?? []).slice(1).map((l) => { const f = l.split(/\s+/); return { filesystem: f[0], size_bytes: Number(f[1]), used_bytes: Number(f[2]), free_bytes: Number(f[3]), use: f[4], mount: f[5] }; }),
        docker_system_df: s.DOCKER ?? [], largest_dirs: dirs, incomplete_roots: incomplete,
        runner_preflight: unreadable
          ? { runner_host: host, verdict: "unreadable", constants: c }
          : { runner_host: host, ...runnerPreflight(total, free, h.BURSTS ?? [], c), constants: c },
        target_headroom: {
          free_gb: freeGb, full_ship_floor_gb: floor, scoped_ship_floor_gb: 5, full_ship_min_services: ship.full_ship_min_services,
          full_ship: freeGb >= floor ? "pass" : "refuse-after-prune", scoped_ship: freeGb >= 5 ? "pass" : "refuse-after-prune",
        },
      };
    }),

    suppressions: (a: { action: "list" | "remove"; address?: string; dry_run?: boolean }, extra?: unknown) => {
      const dry = a.dry_run !== false;
      return run("mail.oci.suppressions", `${a.action} ${a.address ?? "*"} dry_run=${a.action === "remove" && dry}`, extra, async () => {
        const tenancy = env.OCI_TENANCY;
        if (!tenancy) throw new Error("OCI_TENANCY is not set in this service");
        if (a.address && !/^[^\s@'"]+@[^\s@'"]+\.[^\s@'"]+$/.test(a.address)) throw new Error("address is not an email address");
        if (a.action === "remove" && !a.address) throw new Error("remove needs an address");
        const oci = async (args: string[]) => {
          const r = await deps.oci(args);
          if (!r.ok) throw new Error(`oci ${args.slice(0, 3).join(" ")} failed: ${r.stderr.trim().slice(-300)}`);
          return r.stdout;
        };
        const list = async () => {
          const out = await oci(["email", "suppression", "list", "--compartment-id", tenancy, "--all", "--output", "json", ...(a.address ? ["--email-address", a.address] : [])]);
          const rows: any[] = out.trim() ? JSON.parse(out).data ?? [] : [];
          return rows.map((r) => ({ id: r.id, address: r["email-address"], reason: r.reason, created: r["time-created"] }));
        };
        const rows = await list();
        if (a.action === "list") return { count: rows.length, suppressions: rows };
        const hit = rows.filter((r) => String(r.address).toLowerCase() === a.address!.toLowerCase());
        if (!hit.length) return { removed: 0, note: `${a.address} is not on the suppression list` };
        if (dry) return { dry_run: true, would_remove: hit };
        for (const r of hit) await oci(["email", "suppression", "delete", "--suppression-id", r.id, "--force"]);
        return { dry_run: false, removed: hit.length, removed_rows: hit, still_listed: (await list()).length };
      });
    },

    giteaTokens: (a: { action: "list" | "delete"; user?: string; name?: string[]; dry_run?: boolean }, extra?: unknown) => {
      const dry = a.dry_run !== false;
      return run("gitea.tokens", `${a.action} user=${a.user ?? "admin"} name=${(a.name ?? []).join(",")} dry_run=${a.action === "delete" && dry}`, extra, async () => {
        const { GITEA_URL, GITEA_ADMIN_USER: admin, GITEA_ADMIN_PASSWORD: pw } = env;
        if (!GITEA_URL || !admin || !pw) throw new Error("GITEA_URL, GITEA_ADMIN_USER or GITEA_ADMIN_PASSWORD is not set in this service");
        const user = a.user || admin;
        if (!/^[A-Za-z0-9_.-]+$/.test(user)) throw new Error("invalid user name");
        const api = async (path: string, method = "GET") => {
          const r = await deps.fetch(`${GITEA_URL}/api/v1/users/${user}/tokens${path}`, { method, headers: { Authorization: `Basic ${Buffer.from(`${admin}:${pw}`).toString("base64")}` } });
          const text = await r.text();
          if (!r.ok) throw new Error(`Gitea ${method} tokens: HTTP ${r.status} ${text.slice(0, 200)}`);
          return text ? JSON.parse(text) : null;
        };
        const tokens: any[] = [];
        for (let page = 1; page <= 40; page++) {
          const rows: any[] = await api(`?limit=50&page=${page}`);
          tokens.push(...rows);
          if (rows.length < 50) break;
        }
        // only these fields: never the token value or any part of it
        const view = (t: any) => ({ id: t.id, name: t.name, scopes: t.scopes, created: t.created_at, last_used: t.last_used_at ?? t.updated_at });
        if (a.action === "list") return { user, count: tokens.length, tokens: tokens.map(view) };
        const want = a.name ?? [];
        if (!want.length) throw new Error("delete needs name: the token names to delete");
        const hit = tokens.filter((t) => want.includes(t.name));
        const missing = want.filter((n) => !hit.some((t) => t.name === n));
        if (dry) return { user, dry_run: true, would_delete: hit.map(view), missing };
        for (const t of hit) await api(`/${Number(t.id)}`, "DELETE");
        return { user, dry_run: false, deleted: hit.map(view), missing };
      });
    },

    shipDispatch: (a: { services: string; vm?: string; hosted?: boolean; dry_run?: boolean; owner_approved_auth_plane?: boolean }, extra?: unknown) => {
      const dry = a.dry_run !== false, vm = a.vm ?? "all";
      return run("ship.dispatch", `services=${a.services} vm=${vm} hosted=${!!a.hosted} dry_run=${dry} auth_plane_approved=${!!a.owner_approved_auth_plane}`, extra, async () => {
        const asked = a.services.split(",").map((s) => s.trim()).filter(Boolean);
        if (!asked.length) throw new Error("name at least one service, or all");
        if (!/^[A-Za-z0-9_-]+$/.test(vm)) throw new Error("invalid vm");
        const services: Record<string, any> = deps.topology()?.services ?? {};
        const dirs = new Set(Object.values<any>(services).map((s) => s.folder).filter(Boolean));
        const resolved = asked.map((s) => {
          if (s === "all" && asked.length === 1) return s;
          const dir = dirs.has(s) ? s : services[s]?.folder;
          if (!dir) throw new Error(`unknown service: ${s}`);
          return dir as string;
        });
        // fail closed: without the Ship's own auth-plane list nothing is dispatched unapproved
        let auth: string[] | null = null;
        try { auth = JSON.parse(await github(`contents/${ship.auth_plane_path}`, { accept: "application/vnd.github.raw+json" })).services; } catch { auth = null; }
        if (!a.owner_approved_auth_plane) {
          if (!Array.isArray(auth)) throw new Error("the auth-plane list is unreadable; nothing was dispatched");
          const held = resolved.filter((d) => auth!.includes(d));
          if (held.length) throw new Error(`auth-plane service(s) ${held.join(", ")}: refused without owner_approved_auth_plane=true (owner approval required)`);
        }
        const body = { ref: "main", inputs: { services: resolved.join(","), vm, hosted: a.hosted ? "true" : "false" } };
        const note = resolved[0] === "all" ? "services=all: the Ship itself holds the auth plane out" : undefined;
        if (dry) return { dry_run: true, would_dispatch: { repo: ship.repo, workflow: ship.workflow, ...body }, note };
        const since = (deps.now ?? Date.now)() - 5_000;
        const out = await github(`actions/workflows/${ship.workflow}/dispatches`, { method: "POST", body: JSON.stringify({ ...body, return_run_details: true }) });
        let runId: number | undefined = out.trim() ? JSON.parse(out).workflow_run_id : undefined;
        for (let i = 0; !runId && i < 10; i++) {
          await (deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(2_000);
          const runs = JSON.parse(await github(`actions/workflows/${ship.workflow}/runs?event=workflow_dispatch&per_page=5`)).workflow_runs ?? [];
          runId = runs.find((r: any) => Date.parse(r.created_at) >= since)?.id;
        }
        return { dry_run: false, dispatched: body.inputs, run_id: runId ?? null, url: runId ? `https://github.com/${ship.repo}/actions/runs/${runId}` : null, note };
      });
    },
  };
}
