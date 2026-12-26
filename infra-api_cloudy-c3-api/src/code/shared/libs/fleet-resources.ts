// ── #2141 GET /fleet/resources: what every VM and every container of the fleet really uses (Cloud Store > Cloud > Drive) ─────────────────
// ONE batched SSH probe per VM (the poller's pattern), parsed here into numbers. Pure and dependency-free (no runtime imports, only the
// on-demand word is passed in), so test-fleet-resources.ts runs it with node alone against recorded docker / proc output.
// Real values only: a figure the probe did not return is null, never 0, and the container row says why in `note`.

export interface ContainerRes {
  name: string;
  /** running | idle (idle = not running: exited, created, dead, paused or on-demand stopped) */
  run: "running" | "idle";
  /** docker's own word (running, exited, ...), or "stopped (on-demand)" for a declared on-demand container that is down by design */
  state: string;
  status: string;
  image: string;
  /** image layers = docker's "virtual" size minus the writable layer; null when docker did not say */
  image_bytes: number | null;
  /** the container's writable layer */
  writable_bytes: number | null;
  /** named volumes mounted by this container (their full size; a volume shared by two containers counts for both) */
  volume_bytes: number | null;
  /** #2459 the digest ("sha256:...") of the image the container was made from, as the host's docker recorded it from the registry; null when it has none */
  running_digest?: string | null;
  mem_bytes: number | null;
  mem_limit_bytes: number | null;
  cpu_pct: number | null;
  note?: string;
}
export interface VmRes {
  vm: string;
  alias: string;
  reachable: boolean;
  error?: string;
  cpu_pct: number | null;
  cpu_cores: number | null;
  mem_used_bytes: number | null;
  mem_total_bytes: number | null;
  disk_used_bytes: number | null;
  disk_total_bytes: number | null;
  containers: ContainerRes[];
  /** #2459 what the VM itself is: os-release PRETTY_NAME, `uname -srm`, uptime, and the active home-manager generation with the time it was activated */
  os_release?: string | null;
  uname?: string | null;
  uptime_s?: number | null;
  hm_generation?: number | null;
  hm_activated_at?: number | null;
  /** #2459 the image references present on the host (repository:tag), running or not */
  images?: string[];
}

export const PROBE_CMD = [
  "echo '===CPU1===' && head -1 /proc/stat && sleep 1 && echo '===CPU2===' && head -1 /proc/stat && echo '===NPROC===' && nproc",
  "echo '===MEM===' && (free -b 2>/dev/null || true)",
  "echo '===DISK===' && (df -B1 / 2>/dev/null | tail -1 || true)",
  "echo '===PS===' && (docker ps -a --size --format '{{.Names}}|{{.State}}|{{.Image}}|{{.Size}}|{{.Status}}' 2>/dev/null || true)",
  "echo '===STATS===' && (docker stats --no-stream --format '{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}' 2>/dev/null || true)",
  "echo '===MNT===' && (docker inspect -f '{{.Name}}|{{range .Mounts}}{{if eq .Type \"volume\"}}{{.Name}},{{end}}{{end}}' $(docker ps -aq) 2>/dev/null || true)",
  // #2178 `docker system df -v` sizes every volume: on oci-mail (large mail volumes) it takes longer than the 25 s probe budget, so the
  // whole probe timed out and /hosts/oci-mail/installed hung ("not read"). Bounded: past 12 s the volume sizes are left out, the rest answers.
  "echo '===VOL===' && (timeout 12 docker system df -v 2>/dev/null | sed -n '/Local Volumes space usage/,/^$/p' || true)",
  // #2459 the VM rows of Cloud C3 > Stores > Deployed and the image digest each container runs
  "echo '===OS===' && ((. /etc/os-release 2>/dev/null && echo \"$PRETTY_NAME\" || echo) && uname -srm && cut -d' ' -f1 /proc/uptime || true)",
  "echo '===HM===' && (p=\"$HOME/.local/state/nix/profiles/home-manager\"; [ -e \"$p\" ] || p=\"/nix/var/nix/profiles/per-user/$(id -un)/home-manager\"; readlink \"$p\" && stat -c %Y \"$p\" || true)",
  "echo '===INSP===' && (docker inspect -f '{{.Name}}|{{.Image}}|{{.Config.Image}}' $(docker ps -aq) 2>/dev/null || true)",
  "echo '===IMG===' && (docker image ls --no-trunc --digests --format '{{.ID}}|{{.Repository}}|{{.Tag}}|{{.Digest}}' 2>/dev/null || true)",
  "echo '===END==='",
].join(" && ");

const UNITS: Record<string, number> = { b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3, tib: 1024 ** 4 };

/** "1.2GB", "12.3kB", "7.5MiB", "0B" -> bytes; null when it is not a size. Docker's decimal (kB, MB) and binary (KiB, MiB) units both. */
export function toBytes(s: string | undefined): number | null {
  const m = (s ?? "").trim().match(/^([\d.]+)\s*([kKmMgGtT]?i?[bB])$/);
  if (!m) return null;
  const mult = UNITS[m[2].toLowerCase()];
  const v = parseFloat(m[1]);
  return mult === undefined || Number.isNaN(v) ? null : Math.round(v * mult);
}

/** "ghcr.io/o/svc:tag" or "...@sha256:x" -> "ghcr.io/o/svc". */
export function imageRepoOf(ref: string): string {
  const bare = ref.split("@")[0];
  const colon = bare.indexOf(":", bare.lastIndexOf("/") + 1);
  return colon >= 0 ? bare.slice(0, colon) : bare;
}

export function block(out: string, from: string, to: string): string {
  const a = out.indexOf(`===${from}===`);
  if (a < 0) return "";
  const s = a + from.length + 6;
  const b = out.indexOf(`===${to}===`, s);
  return (b < 0 ? out.slice(s) : out.slice(s, b)).trim();
}

/** Busy share of the interval between two `cpu` lines of /proc/stat: 100 * (delta total - delta idle - delta iowait) / delta total. */
export function cpuPct(line1: string, line2: string): number | null {
  const n = (l: string) => l.trim().split(/\s+/).slice(1).map(Number);
  const a = n(line1), b = n(line2);
  if (a.length < 5 || b.length < 5 || a.some(Number.isNaN) || b.some(Number.isNaN)) return null;
  const tot = (x: number[]) => x.slice(0, 8).reduce((s, v) => s + v, 0);
  const idle = (x: number[]) => x[3] + (x[4] ?? 0);
  const dt = tot(b) - tot(a);
  if (dt <= 0) return null;
  return Math.round((1000 * (dt - (idle(b) - idle(a)))) / dt) / 10;
}

/** "12.3kB (virtual 1.2GB)" -> writable layer and image (virtual minus writable). */
export function parseSize(s: string): { writable: number | null; image: number | null } {
  const m = s.match(/^\s*(\S+)\s*(?:\(virtual\s+(\S+)\))?\s*$/);
  if (!m) return { writable: null, image: null };
  const w = toBytes(m[1]);
  const v = toBytes(m[2]);
  return { writable: w, image: w !== null && v !== null ? Math.max(0, v - w) : null };
}

function parseVolumes(txt: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const l of txt.split("\n")) {
    const p = l.trim().split(/\s+/);
    if (p.length >= 3) { const b = toBytes(p[p.length - 1]); if (b !== null) out.set(p[0], b); }
  }
  return out;
}

export function parseProbe(vm: string, alias: string, out: string, onDemand: Set<string>, stoppedOnDemand: string): VmRes {
  const cpu = block(out, "CPU1", "CPU2").split("\n")[0] ?? "";
  const cpu2 = block(out, "CPU2", "NPROC").split("\n")[0] ?? "";
  const mem = block(out, "MEM", "DISK").split("\n").find((l) => l.startsWith("Mem:"))?.trim().split(/\s+/);
  const disk = block(out, "DISK", "PS").trim().split(/\s+/);
  const stats = new Map<string, { cpu: number | null; mem: number | null; limit: number | null }>();
  for (const l of block(out, "STATS", "MNT").split("\n")) {
    const [name, c, mu] = l.split("|");
    if (!name || mu === undefined) continue;
    const [u, lim] = mu.split("/");
    const cv = parseFloat((c ?? "").replace("%", ""));
    stats.set(name, { cpu: Number.isNaN(cv) ? null : cv, mem: toBytes(u), limit: toBytes(lim) });
  }
  const vols = parseVolumes(block(out, "VOL", "OS"));
  const mounts = new Map<string, number | null>();
  for (const l of block(out, "MNT", "VOL").split("\n")) {
    const [rawName, names] = l.split("|");
    if (!rawName) continue;
    const list = (names ?? "").split(",").filter(Boolean);
    mounts.set(rawName.replace(/^\//, ""), list.length === 0 ? 0 : list.every((v) => vols.has(v)) ? list.reduce((s, v) => s + (vols.get(v) ?? 0), 0) : null);
  }
  const imgs = block(out, "IMG", "END").split("\n").map((l) => l.split("|")).filter((p) => p.length === 4);
  const digests = new Map<string, string>();
  for (const l of block(out, "INSP", "IMG").split("\n")) {
    const [rawName, id, ref] = l.split("|");
    if (!rawName || !id || !ref) continue;
    const repo = imageRepoOf(ref);
    const mine = imgs.filter((p) => p[0] === id && p[3].startsWith("sha256:"));
    const d = (mine.find((p) => p[1] === repo) ?? mine[0])?.[3];
    if (d) digests.set(rawName.replace(/^\//, ""), d);
  }
  const os = block(out, "OS", "HM").split("\n");
  const hm = block(out, "HM", "INSP").split("\n");
  const gen = /-(\d+)-link$/.exec(hm[0] ?? "");
  const containers: ContainerRes[] = [];
  for (const l of block(out, "PS", "STATS").split("\n")) {
    const [name, state, image, size, status] = l.split("|");
    if (!name || state === undefined) continue;
    const running = state === "running";
    const st = stats.get(name);
    const sz = parseSize(size ?? "");
    const odDown = !running && onDemand.has(name);
    const c: ContainerRes = {
      name, run: running ? "running" : "idle", state: odDown ? stoppedOnDemand : state, status: status ?? "", image: image ?? "",
      image_bytes: sz.image, writable_bytes: sz.writable, volume_bytes: mounts.get(name) ?? null, running_digest: digests.get(name) ?? null,
      mem_bytes: running ? (st?.mem ?? null) : null, mem_limit_bytes: running ? (st?.limit ?? null) : null, cpu_pct: running ? (st?.cpu ?? null) : null,
    };
    if (!running) c.note = "not running: no memory or CPU is in use";
    else if (!st) c.note = "docker stats returned no row for this container";
    containers.push(c);
  }
  const num = (s: string | undefined) => { const v = Number(s); return s === undefined || Number.isNaN(v) ? null : v; };
  return {
    vm, alias, reachable: true,
    cpu_pct: cpu && cpu2 ? cpuPct(cpu, cpu2) : null, cpu_cores: num(block(out, "NPROC", "MEM")),
    mem_used_bytes: mem ? num(mem[2]) : null, mem_total_bytes: mem ? num(mem[1]) : null,
    disk_used_bytes: disk.length >= 4 ? num(disk[2]) : null, disk_total_bytes: disk.length >= 4 ? num(disk[1]) : null,
    containers,
    os_release: os[0] || null, uname: os[1] || null, uptime_s: os[2] ? Math.floor(Number(os[2])) || null : null,
    hm_generation: gen ? Number(gen[1]) : null, hm_activated_at: gen ? num(hm[1]) : null,
    images: imgs.filter((p) => p[1] !== "<none>" && p[2] !== "<none>").map((p) => `${p[1]}:${p[2]}`),
  };
}

export function unreachable(vm: string, alias: string, error: string): VmRes {
  return { vm, alias, reachable: false, error, cpu_pct: null, cpu_cores: null, mem_used_bytes: null, mem_total_bytes: null, disk_used_bytes: null, disk_total_bytes: null, containers: [] };
}
