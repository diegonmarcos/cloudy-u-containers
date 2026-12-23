// #2082 C1: schema test of build.json#chat_groups (the one declaration of the Cloud Chat Groups).
// Usage: node test-chat-groups.mjs   (cwd = anywhere; reads ../../build.json next to this file)
// Also proves itself: validate() is run on planted defects and must report each one.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Mattermost model.IsValidChannelIdentifier / name rules and the purpose limit (ChannelPurposeMaxRunes).
export const MM_NAME_RE = /^[a-z0-9]+([a-z\-_0-9]+|(__)?)[a-z0-9]+$/;
export const MM_NAME_MAX = 64;
export const MM_PURPOSE_MAX_RUNES = 250;
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export function markerFor(g, t) {
  // Key order is part of the contract: the Python and Go bridges emit exactly this string.
  return "cloud-chat-group:" + JSON.stringify({
    v: 1, g: g.slug, gn: g.name, t: t.slug ?? t.channel, l: t.label, o: t.order, i: t.icon ?? "",
    pin: !!t.pinned, gen: !!t.general, ca: !!g.catch_all,
  });
}

export function validate(cfg) {
  const errs = [];
  const bad = (m) => errs.push(m);
  if (!cfg || cfg.version !== 1) bad("version must be 1");
  if (!Array.isArray(cfg?.groups) || cfg.groups.length === 0) { bad("groups must be a non-empty array"); return errs; }
  const gslugs = new Set(), chats = new Set(), names = new Set();
  for (const g of cfg.groups) {
    const w = `group ${g.slug}`;
    if (typeof g.slug !== "string" || !SLUG.test(g.slug) || g.slug.includes("--")) bad(`${w}: slug must be kebab-case without '--'`);
    if (gslugs.has(g.slug)) bad(`${w}: duplicate group slug`);
    gslugs.add(g.slug);
    if (typeof g.name !== "string" || !g.name) bad(`${w}: name required`);
    if (!Array.isArray(g.topics) || g.topics.length === 0) { bad(`${w}: topics required`); continue; }
    const keys = new Set(), orders = new Set(), threads = new Set();
    let general = 0;
    for (const t of g.topics) {
      const k = t.slug ?? t.channel;
      const tw = `${w} topic ${k}`;
      if (g.catch_all) {
        if (typeof t.channel !== "string" || t.slug !== undefined) bad(`${tw}: a catch_all group lists existing channels (channel, no slug)`);
      } else {
        if (typeof t.slug !== "string" || !SLUG.test(t.slug) || t.slug.includes("--")) bad(`${tw}: slug must be kebab-case without '--'`);
        // #2215 an explicit channel (the C3-BOT folder of the chat_tree: c3-bot-<order>-<slug>) wins over <group>--<topic>
        const name = t.channel ?? `${g.slug}--${t.slug}`;
        if (!MM_NAME_RE.test(name) || name.length > MM_NAME_MAX) bad(`${tw}: channel name ${name} is not a valid Mattermost name`);
        if (t.channel !== undefined && !SLUG.test(t.channel)) bad(`${tw}: channel ${t.channel} must be a hyphen slug (no underscore, no '--')`);
        if (names.has(name)) bad(`${tw}: channel ${name} used twice`);
        names.add(name);
        if (t.legacy_channels !== undefined && (!Array.isArray(t.legacy_channels) || t.legacy_channels.some((o) => typeof o !== "string" || !MM_NAME_RE.test(o) || o === name))) bad(`${tw}: legacy_channels must be former channel names`);
        for (const o of t.legacy_channels ?? []) { if (names.has(o)) bad(`${tw}: legacy channel ${o} used twice`); names.add(o); }
        if (t.display !== undefined && (typeof t.display !== "string" || !t.display || t.display.length > 64)) bad(`${tw}: display must be a channel display name (1..64)`);
      }
      if (keys.has(k)) bad(`${tw}: duplicate`);
      keys.add(k);
      if (!Number.isInteger(t.order) || orders.has(t.order)) bad(`${tw}: order must be a unique integer`);
      orders.add(t.order);
      if (typeof t.label !== "string" || !t.label) bad(`${tw}: label required`);
      if (t.general) general++;
      if (g.telegram) {
        if (!("telegram_thread" in t)) bad(`${tw}: telegram_thread required (null for the general topic)`);
        const th = t.telegram_thread;
        if (!(th === null || (Number.isInteger(th) && th > 0))) bad(`${tw}: telegram_thread must be null or a positive integer`);
        if (threads.has(th)) bad(`${tw}: telegram_thread ${th} used twice`);
        threads.add(th);
        if (t.general && th !== null) bad(`${tw}: the general topic maps to thread null`);
      } else if ("telegram_thread" in t) bad(`${tw}: telegram_thread without group telegram`);
      if (t.icon !== undefined && t.icon !== null && typeof t.icon !== "string") bad(`${tw}: icon must be a string or null`);
      if (!g.catch_all) {
        const full = (t.purpose ? t.purpose + "\n" : "") + markerFor(g, t);
        if (typeof t.purpose !== "string" || !t.purpose || t.purpose.includes("\n")) bad(`${tw}: a one-line purpose is required`);
        if ([...full].length > MM_PURPOSE_MAX_RUNES) bad(`${tw}: purpose + marker is ${[...full].length} runes, over the purpose limit`);
      }
    }
    if (general !== 1) bad(`${w}: exactly one general topic required, found ${general}`);
    if (g.telegram) {
      if (typeof g.telegram.chat_id !== "string" || !/^-100\d{6,}$/.test(g.telegram.chat_id)) bad(`${w}: telegram.chat_id must be a -100... string`);
      if (chats.has(g.telegram.chat_id)) bad(`${w}: telegram.chat_id declared by two groups`);
      chats.add(g.telegram.chat_id);
      const u = g.topics.find((t) => t.slug === g.telegram.unknown_thread);
      if (!u) bad(`${w}: unknown_thread ${g.telegram.unknown_thread} is not a topic slug`);
      if (!threads.has(null)) bad(`${w}: a topic with telegram_thread null (the forum General thread) is required`);
    }
    if (g.catch_all && g.telegram) bad(`${w}: a catch_all group has no telegram mapping`);
    if (g.bots !== undefined && (!Array.isArray(g.bots) || g.bots.some((b) => typeof b !== "string"))) bad(`${w}: bots must be a string array`);
  }
  if (cfg.groups.filter((g) => g.catch_all).length > 1) bad("at most one catch_all group");
  const dms = cfg.dms ?? [];
  if (!Array.isArray(dms)) bad("dms must be an array");
  const dmChats = new Set();
  for (const d of Array.isArray(dms) ? dms : []) {
    if (typeof d.telegram_chat_id !== "string" || !/^\d{5,}$/.test(d.telegram_chat_id)) bad(`dm ${d.telegram_chat_id}: telegram_chat_id must be a positive private chat id string`);
    if (chats.has(d.telegram_chat_id) || dmChats.has(d.telegram_chat_id)) bad(`dm ${d.telegram_chat_id}: chat id declared twice`);
    dmChats.add(d.telegram_chat_id);
    if (typeof d.bot !== "string" || !d.bot) bad(`dm ${d.telegram_chat_id}: bot required`);
    if (typeof d.user !== "string" || !d.user) bad(`dm ${d.telegram_chat_id}: user required`);
    else if (d.user !== "$MM_ADMIN_USERNAME" && /^[a-z0-9._-]+$/.test(d.user) && !d.user.startsWith("$")) bad(`dm ${d.telegram_chat_id}: the owner account is read from $MM_ADMIN_USERNAME, not hardcoded`);
  }
  return errs;
}

const here = dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(readFileSync(join(here, "..", "..", "build.json"), "utf8")).chat_groups;
let fail = 0;
const check = (name, ok, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"} ${name}${extra ? " " + extra : ""}`); if (!ok) fail++; };

const real = validate(cfg);
check("build.json#chat_groups is valid", real.length === 0, real.join("; "));
const c3 = cfg.groups.find((g) => g.slug === "c3-bot");
check("#2215 c3-bot topics are approvals,questions,summary,running,waiting,done (1-Approvals .. 6-Done)", c3 && c3.topics.map((t) => t.slug).join() === "approvals,questions,summary,running,waiting,done");
check("c3-bot forum threads are unchanged per topic: approvals 27, questions 5, summary null, running 6, waiting 2, done 7", c3 && JSON.stringify(c3.topics.map((t) => t.telegram_thread)) === "[27,5,null,6,2,7]");
check("#2215 each topic channel is c3-bot-<order>-<slug>, renamed in place from c3-bot--<slug>, titled 'C3-Bot: <order>-<Label>'", c3 && c3.topics.every((t) => t.channel === `c3-bot-${t.order}-${t.slug}` && JSON.stringify(t.legacy_channels) === JSON.stringify([`c3-bot--${t.slug}`]) && t.display === `C3-Bot: ${t.order}-${t.label}`));
check("#2215 the group is the C3-BOT folder; Summary stays the General topic but is no longer pinned first", c3.name === "C3-BOT" && c3.topics.find((t) => t.general).slug === "summary" && !c3.topics.some((t) => t.pinned));
check("the owner DM (private chat 6431508617) maps the c3-bot to $MM_ADMIN_USERNAME", JSON.stringify(cfg.dms) === JSON.stringify([{ telegram_chat_id: "6431508617", bot: "c3-bot", user: "$MM_ADMIN_USERNAME" }]));
check("the General group is gone: town-square and off-topic are hidden by build.json#hidden_channels (#2163), not grouped", !cfg.groups.some((g) => g.slug === "general" || g.catch_all) && JSON.stringify(JSON.parse(readFileSync(join(here, "..", "..", "build.json"), "utf8")).hidden_channels) === JSON.stringify([{ name: "town-square", how: "hide" }, { name: "off-topic", how: "archive" }]));
check("approvals is order 1, thread 27, icon shield", c3.topics[0].slug === "approvals" && c3.topics[0].order === 1 && c3.topics[0].telegram_thread === 27 && c3.topics[0].icon === "🛡");
check("orders are 1-based in the owner order (approvals 1 .. done 6)", c3.topics.map((t) => t.order).join() === "1,2,3,4,5,6");
check("marker format is stable", markerFor(c3, c3.topics[3]) === 'cloud-chat-group:{"v":1,"g":"c3-bot","gn":"C3-BOT","t":"running","l":"Running","o":4,"i":"⚡","pin":false,"gen":false,"ca":false}');

// planted defects: each must be reported (a guard that cannot go red proves nothing)
const mut = (f) => { const c = structuredClone(cfg); f(c); return validate(c); };
const planted = {
  "duplicate thread": (c) => { c.groups[0].topics[2].telegram_thread = 5; },
  "missing purpose": (c) => { delete c.groups[0].topics[2].purpose; },
  "purpose pushes marker over the limit": (c) => { c.groups[0].topics[2].purpose = "x".repeat(200); },
  "unknown_thread not a topic": (c) => { c.groups[0].telegram.unknown_thread = "nope"; },
  "two general topics": (c) => { c.groups[0].topics[1].general = true; },
  "bad chat id": (c) => { c.groups[0].telegram.chat_id = "123"; },
  "slug with --": (c) => { c.groups[0].topics[1].slug = "a--b"; },
  "marker over purpose limit": (c) => { c.groups[0].topics[1].label = "x".repeat(200); },
  "missing general thread null": (c) => { c.groups[0].topics.find((t) => t.general).telegram_thread = 9; },
  "a topic channel with an underscore": (c) => { c.groups[0].topics[1].channel = "c3_bot_2_questions"; },
  "two topics on one channel": (c) => { c.groups[0].topics[1].channel = c.groups[0].topics[0].channel; },
  "a legacy channel that is the channel itself": (c) => { c.groups[0].topics[1].legacy_channels = [c.groups[0].topics[1].channel]; },
  "a legacy channel claimed by two topics": (c) => { c.groups[0].topics[1].legacy_channels = c.groups[0].topics[0].legacy_channels; },
  "wrong version": (c) => { c.version = 2; },
  "dm chat id clashes with the forum": (c) => { c.dms[0].telegram_chat_id = c.groups[0].telegram.chat_id; },
  "dm owner hardcoded": (c) => { c.dms[0].user = "diego"; },
  "dm without a bot": (c) => { delete c.dms[0].bot; },
  "dm declared twice": (c) => { c.dms.push({ ...c.dms[0] }); },
};
for (const [n, f] of Object.entries(planted)) check(`planted defect is caught: ${n}`, mut(f).length > 0);
// C4: the publishers' C3_CHAT_PUBLISH_URL is the bridge's mesh address (bots dns + c3.port)
const chat = JSON.parse(readFileSync(join(here, "..", "..", "build.json"), "utf8"));
const bridgeUrl = `http://${chat.containers.bots.dns}:${chat.c3.port}`;
export const publishUrlErrs = (url, who) => (url === bridgeUrl ? [] : [`${who}: chat_publish_url ${url} != ${bridgeUrl}`]);
const mcp = JSON.parse(readFileSync(join(here, "..", "..", "..", "infra-api_cloud-infra-mcp", "build.json"), "utf8"));
const relay = JSON.parse(readFileSync(join(here, "..", "..", "..", "infra-ops_c3bot-relay", "build.json"), "utf8"));
check("cloud-infra-mcp chat_publish_url is the bridge address", publishUrlErrs(mcp.env_config.chat_publish_url, "mcp").length === 0);
check("c3bot-relay chat_publish_url is the bridge address", publishUrlErrs(relay.containers.app.chat_publish_url, "relay").length === 0);
check("planted defect is caught: wrong publish url", publishUrlErrs("http://mattermost.mesh.diegonmarcos.com", "x").length === 1);
check("C3_PUBLISH_TOKEN is not in any secrets.required (optional: 503 / skipped without it)", ![chat, mcp, relay].some((b) => (b.secrets?.required ?? []).includes("C3_PUBLISH_TOKEN")));
console.log(fail ? `${fail} failed` : "ok");
process.exit(fail ? 1 : 0);
