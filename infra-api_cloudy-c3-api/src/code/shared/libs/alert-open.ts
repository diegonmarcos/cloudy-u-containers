// #2201 the OPEN alerts per Cloud C3 channel: what Cloud C3 > Obsv > Health shows as "what would post". Pure (no import, `node` runs
// it as it is: test-alert-open.ts). It replays the channel's ntfy messages through the SAME errors-only rules the Cloud Chat router
// applies (user-comm_chat-mattermost build.json#alert_routing: classify post / resolve / drop, [host] and body host matching, the
// split topics, the paging title). The router keeps no table: its state IS "an error post that has no [RESOLVED] mark", and this is
// the same fold: an error opens an item, a recovery of the same subject closes it, an all-good message changes nothing.
// test-alert-open.ts compares every constant below with the chat component's declaration, so the two cannot drift apart.

export const ROUTING = {
  drop_priority_max: 2,
  resolve_title: ["(?i)\\bresolved\\b", "(?i)\\brecovered\\b", "(?i)\\bis running again\\b", "(?i)reachable again", "(?i)auto-repaired"],
  ok_tags: ["white_check_mark", "heavy_check_mark"],
  informational_title: ["(?i)tier-?1 restart:", "(?i)daily ops summary", "(?i)weekly capacity", "(?i)daily connection report", "(?i)auth log analysis", "(?i)evidence vault", "(?i)health: 0 down", "(?i)\\bOK\\b"],
  // #2201 alert audit (same declarations as the Cloud Chat router, build.json#alert_routing.errors_only)
  info_topics: ["dev_commits", "ci_repos-commits", "dev_pull-requests", "dev_releases"],
  info_topics_page_priority: 4,
  // successes and recoveries are published to this topic tagged from-<topic>; they are folded as that topic's messages
  info_topic: "alert_resolve",
  legacy_info_topics: ["info_digest"],
  noise_body: ["sshd\\[\\d+\\]: error: (send_error|kex_exchange_identification|Connection reset|maximum authentication)", "sshd\\[\\d+\\]: (Connection closed by|Timeout before authentication)"],
  open_body: ["(?i)\\b(FAILED|UNREACHABLE|DOWN)\\b", "CRIT=[1-9]", "Disk: (9\\d|100)%"],
  subject_strip: ["(?i)\\b(resolved|recovered|is running again|reachable again|ok|auto-repaired)\\b", "\\([^)]*\\)", "[:.,]"],
  split_topics: ["health_resources", "logs_journal", "health_mesh", "health_containers"],
  also_base_topics: ["health_mesh"],
  host_aliases: { "web-server": "oci-mail", "services-server": "oci-analytics", "arm-server-1": "oci-apps" } as Record<string, string>,
  page_channel: "c3-obsv-alerts-critical",
  page_title: ["CIRCUIT OPEN"],
  host_prefix: "c3-infra-host-",
  // #2211 P4b: a host channel carries only host-level issues (OS, home-manager / nix switch, container deploy, drift, tier1, peer reachability)
  host_level: {
    "always_topics": [
      "logs_journal",
      "health_mesh"
    ],
    "match": [
      "(?i)tier-?1",
      "(?i)home-?manager|nix(os)?[- ]?(switch|rebuild)|nixos-rebuild|hm[- ]switch|activation (script|failed)",
      "(?i)deploy(ment)?\\b.*\\b(fail|error|refus|timed? ?out)|\\b(fail|error)\\w*\\b.*\\bdeploy|ship\\b.*\\b(fail|error)|compose (up|down|pull)\\b.*\\b(fail|error)|provenance|cutover",
      "(?i)drift|outdated (container|image)|stale image|missing container|declared.*not (present|running|deployed)|not deployed here",
      "(?i)\\bdisk\\b|inode|\\bmemory\\b|\\bswap\\b|\\boom\\b|kernel|systemd|\\.service\\b|\\.timer\\b|journal|fsck|reboot|load average|filesystem|read-only file"
    ]
  } as { always_topics: string[]; match: string[] },
};

export interface Msg { id?: string; time: number; topic: string; title?: string; message?: string; priority?: number; tags?: string[] }
export interface OpenItem { key: string; title: string; host: string | null; severity: "critical" | "error" | "warning"; since: number; last_event: number; count: number; topic: string }
export interface ChannelOpen { channel: string; id: string; group: string; label: string; status: "open" | "clean" | "unread"; reason: string | null; open_count: number; last_event: number | null; since: number | null; severity: string | null; items: OpenItem[] }
export interface ChanIn { id: string; name: string; group: string; label: string; aliases?: string[] }

/** JS has no inline (?i): the declared patterns carry it as a prefix, it becomes the i flag. */
export function rx(p: string): RegExp { return p.startsWith("(?i)") ? new RegExp(p.slice(4), "i") : new RegExp(p); }
const hit = (pats: string[], text: string): boolean => pats.some((p) => rx(p).test(text));

export function classify(m: Msg, topic?: string): "post" | "resolve" | "drop" {
  const title = m.title ?? "", body = m.message ?? "";
  if (topic && ROUTING.info_topics.includes(topic) && (m.priority ?? 3) < ROUTING.info_topics_page_priority) return "drop";
  if (!hit(ROUTING.resolve_title, title) && hit(ROUTING.noise_body, body)) return "drop";
  if (hit(ROUTING.resolve_title, title)) return "resolve";
  if ((m.tags ?? []).some((t) => ROUTING.ok_tags.includes(String(t)))) return "resolve";
  if (hit(ROUTING.informational_title, title)) return hit(ROUTING.open_body, body) ? "post" : "drop";
  if ((m.priority ?? 3) <= ROUTING.drop_priority_max) return "drop";
  return "post";
}

/** Peers a message is about: the title's [host], its tags, "- peer (ip)" body lines, the producer's host field, then a peer name written in the body. */
export function hostTokens(m: Msg & { host?: string }, peers: Set<string>): string[] {
  const alias = ROUTING.host_aliases;
  const found: string[] = [];
  const add = (c: string) => { const k = c.trim().toLowerCase(); const p = alias[k] ?? k; if (peers.has(p) && !found.includes(p)) found.push(p); };
  const mt = /^\s*(?:\*\*)?\[([^\]]+)\]/.exec(m.title ?? "");
  const cands: string[] = [];
  if (mt) cands.push(mt[1]);
  cands.push(...(m.tags ?? []).map(String));
  for (const x of (m.message ?? "").matchAll(/^\s*[-*]\s*([A-Za-z0-9._-]+)\s*\(/gm)) cands.push(x[1]);
  cands.forEach(add);
  if (found.length) return found;
  if (typeof m.host === "string") add(m.host);
  if (found.length) return found;
  const text = `${m.title ?? ""}\n${m.message ?? ""}`.toLowerCase();
  const names = new Map<string, string>([...peers].map((p) => [p.toLowerCase(), p.toLowerCase()]));
  for (const [k, v] of Object.entries(alias)) if (peers.has(v)) names.set(k, v);
  for (const nm of [...names.keys()].sort((a, b) => b.length - a.length)) {
    const esc = nm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(?<![a-z0-9_.-])${esc}(?![a-z0-9_.-])`).test(text) && !found.includes(names.get(nm)!)) found.push(names.get(nm)!);
  }
  return found;
}

/** The words that identify what recovered / failed: the title without its [host], status words and brackets. */
export function subjectWords(title: string): string[] {
  let t = (title ?? "").replace(/^\s*(\*\*)?\[[^\]]+\]\s*/, "");
  for (const w of ROUTING.subject_strip) t = t.replace(new RegExp(rx(w).source, rx(w).flags + "g"), " ");
  return [...t.toLowerCase().matchAll(/[a-z0-9_.-]{3,}/g)].map((x) => x[0]);
}

const sev = (p: number | undefined): OpenItem["severity"] => ((p ?? 3) >= 5 ? "critical" : (p ?? 3) >= 4 ? "error" : "warning");
const RANK = { critical: 3, error: 2, warning: 1 } as const;

/** #2211 P4b: is the message a host-level issue? A service or application error is not and never lands in a host channel. */
export function isHostLevel(topic: string, m: Msg): boolean {
  const hl = ROUTING.host_level;
  if (hl.always_topics.includes(topic)) return true;
  const text = `${m.title ?? ""}\n${m.message ?? ""}`;
  return hl.match.some((p) => rx(p).test(text));
}

/** Channel names a message lands in (the router's route_channels): the host channels of the split topics, else the topic's own channel. */
export function targets(m: Msg & { host?: string }, topicChannel: Map<string, string>, peers: Set<string>): string[] {
  const base = topicChannel.get(m.topic);
  let out: string[] = [];
  if (ROUTING.split_topics.includes(m.topic)) {
    out = isHostLevel(m.topic, m) ? hostTokens(m, peers).map((h) => ROUTING.host_prefix + h) : [];
    if (out.length && ROUTING.also_base_topics.includes(m.topic) && base) out.push(base);
  }
  if (!out.length && base) out = [base];
  if (classify(m, m.topic) === "post" && ROUTING.page_title.some((x) => (m.title ?? "").includes(x))) out.push(ROUTING.page_channel);
  return [...new Set(out)];
}

/** A message of the info topic tagged from-<topic> is that topic's message (a recovery closes its open item there). */
export function fromOrigin(m: Msg): Msg {
  const origin = (m.tags ?? []).map(String).find((x) => x.startsWith("from-"));
  if (m.topic !== ROUTING.info_topic && !(ROUTING.legacy_info_topics.includes(m.topic) && origin)) return m;
  return origin ? { ...m, topic: origin.slice(5) } : m;
}

/** Fold the messages (any order) into the open items of every channel. [readOk] false = the channel's topics could not be read. */
export function openByChannel(channels: ChanIn[], msgs: Msg[], opts: { readOk?: boolean; reason?: string | null } = {}): ChannelOpen[] {
  const topicChannel = new Map<string, string>();
  for (const c of channels) for (const a of c.aliases ?? []) topicChannel.set(a, c.name);
  const peers = new Set(channels.filter((c) => c.name.startsWith(ROUTING.host_prefix)).map((c) => c.name.slice(ROUTING.host_prefix.length)));
  const per = new Map<string, Map<string, OpenItem>>();
  for (const c of channels) per.set(c.name, new Map());
  for (const raw of [...msgs].sort((a, b) => a.time - b.time)) {
    const m = fromOrigin(raw);
    const kind = classify(m, m.topic);
    const report = m !== raw || raw.topic === ROUTING.info_topic;
    if (kind === "drop" || (report && kind !== "resolve")) continue;    // #2398 a report only ever closes
    for (const ch of targets(m, topicChannel, peers)) {
      const items = per.get(ch);
      if (!items) continue;
      const words = subjectWords(m.title ?? "");
      if (kind === "post") {
        const host = ch.startsWith(ROUTING.host_prefix) ? ch.slice(ROUTING.host_prefix.length) : (hostTokens(m, peers)[0] ?? null);
        const key = `${host ?? ""}|${words.join(" ") || (m.title ?? "")}`;
        const cur = items.get(key);
        const s = sev(m.priority);
        items.set(key, cur ? { ...cur, last_event: m.time, count: cur.count + 1, severity: RANK[s] > RANK[cur.severity] ? s : cur.severity }
                           : { key, title: (m.title ?? m.message ?? "").slice(0, 160), host, severity: s, since: m.time, last_event: m.time, count: 1, topic: m.topic });
      } else if (words.length) {
        for (const [k, it] of items) if (words.every((w) => `${it.title}`.toLowerCase().includes(w) || subjectWords(it.title).includes(w))) items.delete(k);
      }
    }
  }
  return channels.map((c) => {
    const items = [...(per.get(c.name)?.values() ?? [])].sort((a, b) => b.last_event - a.last_event);
    const readOk = opts.readOk !== false;
    const top = items.reduce<string | null>((acc, i) => (acc === null || RANK[i.severity] > RANK[acc as keyof typeof RANK] ? i.severity : acc), null);
    return {
      channel: c.name, id: c.id, group: c.group, label: c.label,
      status: !readOk ? "unread" : items.length ? "open" : "clean", reason: !readOk ? (opts.reason ?? "ntfy not read") : null,
      open_count: items.length, last_event: items[0]?.last_event ?? null, since: items.length ? Math.min(...items.map((i) => i.since)) : null, severity: top, items,
    };
  });
}
