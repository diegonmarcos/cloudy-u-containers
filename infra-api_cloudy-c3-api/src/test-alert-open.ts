// #2201 contract test of GET /alerts/open: the open alerts per Cloud C3 channel (alert-open.ts + the route). No network.
//  P  the rule constants equal the Cloud Chat router's declaration (build.json#alert_routing) and notify-policy hosts: they cannot drift
//  O  an error opens an item (since / last_event / severity), a recovery of the same subject closes it, all-good opens nothing, "clean" when nothing is open
//  H  host routing: [host], OS alias, producer host field, body name; CIRCUIT OPEN also opens an item on the paging channel
//  U  an unreadable channel is "unread", never "clean"
//  R  the route is registered, takes channel / since, and the response carries the documented shape
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import * as m from "./code/shared/libs/alert-open.ts";

const here = dirname(fileURLToPath(import.meta.url));
let n = 0;
const t = (name: string, fn: () => void) => { fn(); n++; console.log("ok   " + name); };

const chat = JSON.parse(readFileSync(join(here, "..", "..", "user-comm_chat-mattermost", "build.json"), "utf8")).alert_routing;
t("P1 the errors-only regex sets equal the chat router's", () => {
  for (const k of ["resolve_title", "ok_tags", "informational_title", "open_body", "subject_strip", "noise_body", "info_topic", "legacy_info_topics"]) assert.deepEqual((m.ROUTING as any)[k], chat.errors_only[k], k);
  // the router posts its exempt feeds (#2243 commits); a feed post is still never an OPEN alert, so both lists are feeds here
  assert.deepEqual([...m.ROUTING.info_topics].sort(), [...chat.errors_only.info_topics, ...chat.errors_only.exempt_topics].sort(), "info_topics");
  assert.equal(m.ROUTING.drop_priority_max, chat.errors_only.drop_priority_max); assert.equal(m.ROUTING.info_topics_page_priority, chat.errors_only.info_topics_page_priority);
});
t("P2 split topics, base topics, host aliases, page channel and title equal the chat router's", () => {
  assert.deepEqual(m.ROUTING.split_topics, chat.hosts.split_topics); assert.deepEqual(m.ROUTING.also_base_topics, chat.hosts.also_base_topics);
  assert.deepEqual(m.ROUTING.host_aliases, chat.hosts.aliases); assert.equal(m.ROUTING.host_prefix, chat.hosts.prefix);
  assert.deepEqual(m.ROUTING.host_level, chat.hosts.host_level, "the host-level declaration");
  assert.equal(m.ROUTING.page_channel, chat.page_channel); assert.deepEqual(m.ROUTING.page_title, chat.page_title);
});

const CH: m.ChanIn[] = [
  { id: "c3:c3-network-dns", name: "c3-network-dns", group: "Network", label: "c3-network-dns", aliases: ["health_dns"] },
  { id: "c3:c3-network-mesh", name: "c3-network-mesh", group: "Network", label: "c3-network-mesh", aliases: ["health_mesh"] },
  { id: "c3:c3-obsv-sec-tls", name: "c3-obsv-sec-tls", group: "Obsv-Sec", label: "c3-obsv-sec-tls", aliases: ["sec_tls"] },
  { id: "c3:c3-obsv-alerts-critical", name: "c3-obsv-alerts-critical", group: "Obsv-Health", label: "c3-obsv-alerts-critical", aliases: ["health_resources", "logs_journal", "health_containers"] },
  { id: "c3:c3-infra-host-oci-apps", name: "c3-infra-host-oci-apps", group: "Infra", label: "oci-apps (vm)" },
  { id: "c3:c3-infra-host-oci-mail", name: "c3-infra-host-oci-mail", group: "Infra", label: "oci-mail (vm)" },
  { id: "c3:c3-infra-host-termux", name: "c3-infra-host-termux", group: "Infra", label: "termux (device)" },
];
const msg = (topic: string, time: number, title: string, message = "", priority = 4, extra: Record<string, unknown> = {}): m.Msg => ({ topic, time, title, message, priority, ...extra } as m.Msg);
const by = (rows: m.ChannelOpen[], name: string) => rows.find((r) => r.channel === name)!;

t("O0 a recovery published to the info topic (from-<topic>) closes the item of that topic; without the tag it closes nothing", () => {
  const err = msg("sec_tls", 1000, "TLS cert expiring: vault.example", "", 4);
  const ok = (tags: string[]) => msg("info_digest", 2000, "TLS cert expiring: vault.example resolved", "", 2, { tags });
  assert.equal(by(m.openByChannel(CH, [err, ok(["white_check_mark", "from-sec_tls"])]), "c3-obsv-sec-tls").status, "clean");
  assert.equal(by(m.openByChannel(CH, [err, ok(["white_check_mark"])]), "c3-obsv-sec-tls").status, "open");
  assert.equal(by(m.openByChannel(CH, [msg("dev_commits", 1, "[PUSH] x", "", 3)]), "c3-obsv-sec-tls").status, "clean");
});

t("O1 an error opens an item with since / last_event / severity; a channel with nothing open is clean", () => {
  const r = m.openByChannel(CH, [msg("sec_tls", 1000, "TLS cert expires in 3 days: vault.example", "", 4)]);
  const c = by(r, "c3-obsv-sec-tls");
  assert.equal(c.status, "open"); assert.equal(c.open_count, 1); assert.equal(c.since, 1000); assert.equal(c.last_event, 1000); assert.equal(c.severity, "error");
  assert.equal(by(r, "c3-network-dns").status, "clean"); assert.equal(by(r, "c3-network-dns").open_count, 0); assert.equal(by(r, "c3-network-dns").severity, null);
});
t("O2 the same error again keeps one item: since stays, last_event and count move, the worst severity wins", () => {
  const r = m.openByChannel(CH, [msg("health_dns", 1000, "DNS FAILED for a.example", "", 4), msg("health_dns", 2000, "DNS FAILED for a.example", "", 5)]);
  const c = by(r, "c3-network-dns");
  assert.equal(c.open_count, 1); assert.equal(c.items[0].since, 1000); assert.equal(c.items[0].last_event, 2000); assert.equal(c.items[0].count, 2); assert.equal(c.severity, "critical");
});
t("O3 a recovery of the same subject closes it; a recovery of another subject does not", () => {
  const e = msg("health_dns", 1000, "DNS FAILED for a.example", "", 4);
  assert.equal(by(m.openByChannel(CH, [e, msg("health_dns", 2000, "DNS recovered for a.example", "", 3)]), "c3-network-dns").status, "clean");
  assert.equal(by(m.openByChannel(CH, [e, msg("health_dns", 2000, "DNS recovered for zeta.test", "", 3)]), "c3-network-dns").status, "open");
});
t("O4 an all-good message opens nothing (OK title, low priority, ok tag, an all-green report)", () => {
  const r = m.openByChannel(CH, [msg("sec_tls", 1, "TLS check OK", "", 3), msg("sec_tls", 2, "anything", "", 2), msg("sec_tls", 3, "x", "", 4, { tags: ["white_check_mark"] }), msg("sec_tls", 4, "Daily connection report", "all fine", 3)]);
  assert.equal(by(r, "c3-obsv-sec-tls").status, "clean");
});
t("O5 an informational report with something open does open", () => {
  assert.equal(by(m.openByChannel(CH, [msg("sec_tls", 1, "Daily connection report", "oci-apps: DOWN", 3)]), "c3-obsv-sec-tls").status, "open");
});
t("H1 [host], OS alias, producer host field and body name all land in the peer's channel", () => {
  const r = m.openByChannel(CH, [
    msg("health_resources", 10, "[oci-apps] disk high"), msg("logs_journal", 11, "[arm-server-1] unit failed x-svc"), msg("health_resources", 12, "Disk full", "root volume at 97%", 4, { host: "termux" }),
    msg("health_resources", 13, "Memory high", "oci-mail swap at 95%"),
  ]);
  assert.equal(by(r, "c3-infra-host-oci-apps").open_count, 2); assert.equal(by(r, "c3-infra-host-termux").open_count, 1); assert.equal(by(r, "c3-infra-host-oci-mail").open_count, 1);
  assert.equal(by(r, "c3-obsv-alerts-critical").status, "clean", "a host error never lands in the health channel");
});
t("H5 a service error never opens an item in a host channel; a nix switch failure, a deploy error and a drift item do", () => {
  const r = m.openByChannel(CH, [msg("health_containers", 1, "[oci-apps] Container webmail unhealthy", "healthcheck failing"), msg("health_resources", 2, "[oci-apps] Service Endpoint DOWN", "HTTP 502")]);
  assert.equal(by(r, "c3-infra-host-oci-apps").status, "clean"); assert.equal(by(r, "c3-obsv-alerts-critical").open_count, 2, "service errors stay in the consolidated stream");
  const h = m.openByChannel(CH, [msg("health_resources", 1, "[oci-apps] home-manager switch FAILED", "activation script exited 1"), msg("health_resources", 2, "[oci-apps] Deploy FAILED", "compose up refused"), msg("health_containers", 3, "[oci-apps] Container drift", "2 outdated containers")]);
  assert.equal(by(h, "c3-infra-host-oci-apps").open_count, 3);
});
t("H2 a host-less error of a split topic stays in the topic's channel", () => {
  assert.equal(by(m.openByChannel(CH, [msg("health_resources", 1, "Memory pressure", "swap", 4)]), "c3-obsv-alerts-critical").open_count, 1);
});
t("H3 CIRCUIT OPEN also opens an item on the paging channel; a host recovery closes the host item", () => {
  const r = m.openByChannel(CH, [msg("health_resources", 1, "[web-server] Tier-1 CIRCUIT OPEN: stalwart", "", 5)]);
  assert.equal(by(r, "c3-infra-host-oci-mail").open_count, 1); assert.equal(by(r, "c3-obsv-alerts-critical").open_count, 1); assert.equal(by(r, "c3-obsv-alerts-critical").severity, "critical");
  const r2 = m.openByChannel(CH, [msg("health_resources", 1, "[web-server] Tier-1 CIRCUIT OPEN: stalwart", "", 5), msg("health_resources", 2, "[web-server] Tier-1 resolved: stalwart is running again", "", 3)]);
  assert.equal(by(r2, "c3-infra-host-oci-mail").status, "clean");
});
t("H4 the mesh topic reaches the host and the base channel", () => {
  const r = m.openByChannel(CH, [msg("health_mesh", 1, "Mesh Health FAILED", "  - termux (10.0.0.9) port 22 UNREACHABLE", 5)]);
  assert.equal(by(r, "c3-infra-host-termux").open_count, 1); assert.equal(by(r, "c3-network-mesh").open_count, 1);
});
t("U1 an unreadable ntfy makes every channel unread with the reason, never clean", () => {
  const r = m.openByChannel(CH, [], { readOk: false, reason: "ntfy HTTP 429" });
  assert.ok(r.every((c) => c.status === "unread" && c.reason === "ntfy HTTP 429"));
});
t("U2 a message of a topic no channel owns is ignored", () => {
  assert.ok(m.openByChannel(CH, [msg("nobody", 1, "FAILED")]).every((c) => c.status === "clean"));
});

// R the route and the engine glue are wired as documented
const route = readFileSync(join(here, "code/api/routes/alertChannels.ts"), "utf8");
const eng = readFileSync(join(here, "code/shared/libs/alert-engine.ts"), "utf8");
t("R1 GET /alerts/open is registered, takes channel and since, and is documented with its shape", () => {
  assert.match(route, /app\.get<[^>]*>\("\/alerts\/open"/); assert.match(route, /req\.query\.channel/); assert.match(route, /req\.query\.since/);
  for (const w of ["status:", "open_count", "last_event", "since", "severity", "items:"]) assert.ok(route.includes(w), w);
});
t("R2 the engine reads only c3-channel rows and reports a failed read as unread, memoised for a minute", () => {
  assert.match(eng, /kind === "c3-channel"/); assert.match(eng, /readOk: !reason/); assert.match(eng, /OPEN_FLOOR_MS = 60_000/);
});
t("R3 the route adds no auth of its own (mesh trusted, public path needs the bearer: plugins/auth.ts)", () => {
  assert.ok(!/\/alerts\/open[^\n]*preHandler|skipAuth|public: true/.test(route));
});
console.log(`PASS ${n} checks`);
