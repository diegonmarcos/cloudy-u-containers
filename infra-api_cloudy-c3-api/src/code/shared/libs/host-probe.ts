// ── #2248 per-host headroom and mesh path probes (Cloud C3 > Obsv > Health) ─────────────────────────────────────────────
// Pure and dependency-free (test-host-probe.ts runs it with node alone against recorded output): the two shell commands the poller
// batches over its existing SSH probe, and their parsers. A figure the host did not return is null, never 0.

/** One tick's reading of a host; the counters are cumulative and only become rates against the previous reading. */
export interface HostRaw {
  cores: number | null;
  load1: number | null; load5: number | null; load15: number | null;
  /** /proc/stat jiffies: total, idle (incl. iowait), iowait */
  cpu: { total: number; idle: number; iowait: number } | null;
  /** bytes received + sent on the physical interfaces */
  netBytes: number | null;
  conntrack: number | null; conntrackMax: number | null;
  diskTotal: number | null; diskUsed: number | null;
}

export interface HostNow extends HostRaw { at: string; cpuPct: number | null; iowaitPct: number | null; netMbit: number | null }

/** Appended to the poller's per-VM SSH command; never fails it. */
export const HOST_CMD = "echo '===HOST===' && { cat /proc/loadavg; echo \"cores $(nproc)\"; head -1 /proc/stat; cat /proc/net/dev; " +
  "echo \"ct $(cat /proc/sys/net/netfilter/nf_conntrack_count 2>/dev/null) $(cat /proc/sys/net/netfilter/nf_conntrack_max 2>/dev/null)\"; " +
  "echo \"disk $(df -B1 / 2>/dev/null | tail -1)\"; } 2>/dev/null || true";

const num = (s: string | undefined): number | null => { const v = Number(s); return s === undefined || s === "" || Number.isNaN(v) ? null : v; };
/** Interfaces that would count the same bytes twice (tunnels, bridges, veth) or none that leave the host. */
const VIRTUAL = /^(lo|docker|br-|veth|wg|tun|tap|virbr|tailscale)/;

export function parseHost(block: string): HostRaw {
  const lines = block.split("\n").map((l) => l.trim());
  const load = (lines.find((l) => /^\d+\.\d+ \d+\.\d+ \d+\.\d+ /.test(l)) ?? "").split(/\s+/);
  const stat = lines.find((l) => /^cpu\s/.test(l))?.split(/\s+/).slice(1, 9).map(Number);
  const cpu = stat && stat.length >= 5 && !stat.some(Number.isNaN)
    ? { total: stat.reduce((s, v) => s + v, 0), idle: stat[3] + stat[4], iowait: stat[4] } : null;
  let net: number | null = null;
  for (const l of lines) {
    const m = l.match(/^([^\s:]+):\s*(\d.*)$/);
    if (!m || VIRTUAL.test(m[1])) continue;
    const f = m[2].split(/\s+/).map(Number);
    if (f.length >= 9 && !Number.isNaN(f[0]) && !Number.isNaN(f[8])) net = (net ?? 0) + f[0] + f[8];
  }
  const ct = (lines.find((l) => l.startsWith("ct ")) ?? "").split(/\s+/);
  const disk = (lines.find((l) => l.startsWith("disk ")) ?? "").split(/\s+/);
  return {
    cores: num((lines.find((l) => l.startsWith("cores ")) ?? "").split(/\s+/)[1]),
    load1: num(load[0]), load5: num(load[1]), load15: num(load[2]),
    cpu, netBytes: net,
    conntrack: ct.length >= 3 ? num(ct[1]) : null, conntrackMax: ct.length >= 3 ? num(ct[2]) : null,
    diskTotal: disk.length >= 5 ? num(disk[2]) : null, diskUsed: disk.length >= 5 ? num(disk[3]) : null,
  };
}

const r1 = (v: number) => Math.round(v * 10) / 10;

/** [cur] with the rates since [prev]; no previous reading (or a counter that went back: a reboot) leaves the rate null. */
export function hostNow(cur: HostRaw, prev: HostNow | undefined, at: string): HostNow {
  let cpuPct: number | null = null, iowaitPct: number | null = null, netMbit: number | null = null;
  if (prev?.cpu && cur.cpu) {
    const dt = cur.cpu.total - prev.cpu.total;
    if (dt > 0) {
      cpuPct = r1((100 * (dt - (cur.cpu.idle - prev.cpu.idle))) / dt);
      iowaitPct = r1((100 * (cur.cpu.iowait - prev.cpu.iowait)) / dt);
    }
  }
  const secs = prev ? (Date.parse(at) - Date.parse(prev.at)) / 1000 : 0;
  if (prev && secs > 0 && prev.netBytes !== null && cur.netBytes !== null && cur.netBytes >= prev.netBytes)
    netMbit = Math.round(((cur.netBytes - prev.netBytes) * 8) / secs / 1e4) / 100;
  return { ...cur, at, cpuPct, iowaitPct, netMbit };
}

/** The series the poller stores per host (metric name, value), nulls left out. */
export function hostSamples(n: HostNow, memUsedMb: number | null): Array<[string, number]> {
  const all: Array<[string, number | null]> = [
    ["cpu", n.cpuPct], ["load", n.load1], ["iowait", n.iowaitPct], ["net_mbit", n.netMbit],
    ["mem_gb", memUsedMb === null ? null : Math.round((memUsedMb / 1024) * 100) / 100],
    ["disk_free_gb", n.diskTotal !== null && n.diskUsed !== null ? Math.round((n.diskTotal - n.diskUsed) / 1e8) / 10 : null],
    ["conntrack_pct", n.conntrack !== null && n.conntrackMax ? r1((100 * n.conntrack) / n.conntrackMax) : null],
  ];
  return all.filter((x): x is [string, number] => x[1] !== null);
}

export const HOST_SERIES = ["cpu", "load", "mem_gb", "disk_free_gb", "iowait", "net_mbit", "conntrack_pct"] as const;

/** At most [buckets] points of [points] over [from, to] (epoch ms), each the mean of its bucket: [epoch seconds, value]. */
export function downsample(points: { ts: string; value: number }[], from: number, to: number, buckets = 96): Array<[number, number]> {
  const w = (to - from) / buckets;
  if (w <= 0) return [];
  const acc = new Map<number, { s: number; n: number }>();
  for (const p of points) {
    // sqlite's datetime('now') form has no zone and is UTC
    const t = Date.parse(/Z|[+-]\d\d:?\d\d$/.test(p.ts) ? p.ts : p.ts.replace(" ", "T") + "Z");
    if (Number.isNaN(t) || t < from || t > to) continue;
    const i = Math.min(buckets - 1, Math.floor((t - from) / w));
    const a = acc.get(i) ?? { s: 0, n: 0 };
    a.s += p.value; a.n += 1;
    acc.set(i, a);
  }
  return [...acc.entries()].sort((a, b) => a[0] - b[0]).map(([i, a]) => [Math.round((from + (i + 0.5) * w) / 1000), Math.round((a.s / a.n) * 100) / 100]);
}

// ── mesh paths ───────────────────────────────────────────────────────────

/** What a path probe asks besides the mesh addresses: the API's own declared public route and mesh name (build.json domain, health.path, dns). */
export const PATH_PROBE = {
  publicUrl: "https://api.diegonmarcos.com/c3-infra-api/health",
  dnsName: "cloudy-c3-api.mesh.diegonmarcos.com",
  dnsServer: "10.0.0.1",
  v6Prefix: "fd0c:1d00",
};

export interface PathTarget { to: string; family: "v4" | "v6"; ip: string }
export interface PathHit { to: string; family: "v4" | "v6"; loss_pct: number | null; rtt_ms: number | null }
export interface PathSource {
  vm: string; reachable: boolean; peers: PathHit[];
  public_ms: number | null; public_http: number | null; dns_ms: number | null; shim_listeners: number | null;
}

const SAFE_IP = /^[0-9a-fA-F.:]+$/;

/**
 * One VM's probe of every target, the public edge, mesh DNS and the v6 mesh listeners; a target that is not an address is skipped.
 * A path is timed by three TCP connects to the discard port: the refusal (or the connect) is the round trip. No ping: an unprivileged SSH
 * user has no ICMP socket on these hosts, and nothing listening is touched, so no service logs the probe.
 */
export function pathCmd(targets: PathTarget[], publicUrl: string, dnsServer: string, dnsName: string, v6Prefix: string, tries = 3): string {
  const ips = targets.map((t) => t.ip).filter((ip) => SAFE_IP.test(ip)).join(" ");
  const seq = Array.from({ length: tries }, (_, i) => i + 1).join(" ");
  // #2486 one path probe at a time on the probing host: an earlier one that is still running is not joined by a second.
  return `exec 9>/tmp/c3-path-probe.lock; flock -n 9 || { echo BUSY; exit 0; }; for t in ${ips}; do u=$t; case $t in *:*) u="[$t]";; esac; s=""; for i in ${seq}; do r=$(curl -g -sv -o /dev/null -m 2 -w 'T %{time_total} E' http://$u:9/ 2>&1); case "$r" in *"Connection refused"*|*"Connected to"*) s="$s $(echo "$r" | sed -n 's/.*T \\([0-9.]*\\) E.*/\\1/p')";; *) s="$s x";; esac; done; echo "$s" | awk -v t="$t" '{n=0;a=0;for(i=1;i<=NF;i++) if($i!="x"){n++;a+=$i}; if(n) printf "P %s %d %.2f\\n",t,(NF-n)*100/NF,a*1000/n; else printf "P %s 100\\n",t}'; done; ` +
    `echo "PUB $(curl -s -o /dev/null -m 5 -w '%{time_total} %{http_code}' '${publicUrl}' 2>/dev/null)"; ` +
    `echo "DNS $(dig +time=2 +tries=1 @${dnsServer} ${dnsName} 2>/dev/null | awk '/Query time/{print $4}')"; ` +
    `echo "SHIM $(command -v ss >/dev/null && ss -H -ltn 2>/dev/null | grep -c '\\[${v6Prefix}')"; true`;
}

export function parsePaths(vm: string, out: string, targets: PathTarget[]): PathSource {
  const peers: PathHit[] = [];
  let publicMs: number | null = null, publicHttp: number | null = null, dns: number | null = null, shim: number | null = null;
  for (const l of out.split("\n")) {
    const f = l.trim().split(/\s+/);
    if (f[0] === "P") {
      const t = targets.find((x) => x.ip === f[1]);
      if (t) {
        const loss = num(f[2]);
        peers.push({ to: t.to, family: t.family, loss_pct: loss, rtt_ms: loss === 100 ? null : num(f[3]) });
      }
    } else if (f[0] === "PUB") {
      const s = num(f[1]), code = num(f[2]);
      if (code) { publicHttp = code; publicMs = s === null ? null : Math.round(s * 1000); }
      else if (f.length > 1) publicHttp = 0;
    } else if (f[0] === "DNS") dns = num(f[1]);
    else if (f[0] === "SHIM") shim = num(f[1]);
  }
  return { vm, reachable: true, peers, public_ms: publicMs, public_http: publicHttp, dns_ms: dns, shim_listeners: shim };
}
