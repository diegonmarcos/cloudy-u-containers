import type { FastifyInstance } from "fastify";
import { getConfig, getVmSshAlias, serviceContainerNames } from "../../shared/libs/config.js";
import { declaredContainers } from "../../shared/libs/declared-containers.js";
import { openAlerts, channelRows, channelMessages, channelById, forceDown, runAlertProbes, catalogue, NtfyRateLimited } from "../../shared/libs/alert-engine.js";

// ── #2119 /alerts/channels (owned by Obsv > Logs > Alerts `/alerts/*` in the vendored hierarchy) — Cloud C3 > Obsv > Alerts (Channels Apps | Channels Websites | Channels Infra) ──────────
//   GET  /alerts/channels[?posts=0]            (posts=0: the list only, no ntfy read: the phone reads ntfy itself) every channel of the GENERATED catalogue (api/alert-channels.json): name,
//                                             section, topic, RSS feed, status (up/down/unknown + reason, from the probe
//                                             state machine; infra channels from their newest post), probe figures, and
//                                             the post times of the last 7 days (the phone counts unread from them)
//   GET  /alerts/channels/:id/messages         the channel's messages, newest first (?since=168h&limit=200)
//   POST /alerts/channels/:id/synthetic        {"action":"down"|"clear"} the synthetic down/recover test of one target:
//                                             down forces its probe to fail (expires after 30 min) and runs the state
//                                             machine down_after times, so the real down post goes out; clear lifts it and
//                                             runs the real probe once, so the real recovered post goes out
//   GET  /alerts/open[?channel=<c3 channel name>&since=168h]   #2201 #2215 the OPEN alerts per Cloud C3 channel (c3-infra-host-<peer>, c3-network-*, c3-stores-*, c3-obsv-*):
//                                             {generated_at, window, read_error, counts{channels,open,clean,unread,open_items}, channels:[{channel, id, group, label,
//                                             status: "open"|"clean"|"unread", reason, open_count, since, last_event, severity: critical|error|warning|null,
//                                             items:[{key, title, host, severity, since, last_event, count, topic}]}]}; times are unix seconds. The same errors-only rules
//                                             as the Cloud Chat router (alert-open.ts): an error opens an item, a recovery of the same subject closes it, all-good changes nothing.
//   POST /alerts/channels/probe                one full probe run now (and the consolidated report with ?report=1)
//   GET  /alerts/declared-containers           #2201 {generated_at, hosts:{<host alias = mesh peer id, e.g. oci-mail>:[container...]}, all:[...]}: the containers each host declares (deploy.host of their build.json); the Cloud Chat
//                                             router turns a tier1 event for a container its host does not declare into one config warning in that host's channel instead of a page
// AUTH is plugins/auth.ts, unchanged: the mesh is trusted, the public c3-pvt path needs the bearer or the cookie.
export async function registerAlertChannelsRoutes(app: FastifyInstance) {
  app.get<{ Querystring: { posts?: string } }>("/alerts/channels", async (req) => channelRows(Date.now(), req.query.posts !== "0"));

  app.get("/alerts/declared-containers", async () => declaredContainers(Object.fromEntries(
    Object.entries(getConfig().services as Record<string, any>).map(([name, s]) => [name, { vm: s?.vm === "all" || s?.vm === "local" || !s?.vm ? s?.vm : getVmSshAlias(s.vm), containers: serviceContainerNames(s, name) }]))));

  app.get<{ Querystring: { channel?: string; since?: string } }>("/alerts/open", async (req) => {
    const since = /^(\d{1,4}[smh]|\d{9,11})$/.test(req.query.since ?? "") ? req.query.since! : "168h";
    return openAlerts(Date.now(), since, /^[a-z0-9_-]{1,80}$/.test(req.query.channel ?? "") ? req.query.channel : undefined);
  });

  app.get<{ Params: { id: string }; Querystring: { since?: string; limit?: string } }>("/alerts/channels/:id/messages", async (req, reply) => {
    const since = /^(\d{1,4}[smh]|all|\d{9,11})$/.test(req.query.since ?? "") ? req.query.since! : "168h";
    try {
      const r = await channelMessages(req.params.id, since, Number(req.query.limit ?? 200) || 200);
      return r ?? reply.code(404).send({ error: `${req.params.id} is not a catalogue channel` });
    } catch (e) {
      if (e instanceof NtfyRateLimited) return reply.code(429).header("retry-after", String(e.retryAfterS)).send({ error: e.message, retry_after_s: e.retryAfterS });
      return reply.code(502).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{ Params: { id: string }; Body: { action?: string } }>("/alerts/channels/:id/synthetic", async (req, reply) => {
    const c = channelById(req.params.id);
    if (!c || !c.probes.length) return reply.code(404).send({ error: `${req.params.id} is not a probed catalogue channel` });
    const action = req.body?.action;
    if (action !== "down" && action !== "clear") return reply.code(400).send({ error: "action must be 'down' or 'clear'" });
    const runs: string[] = [];
    if (action === "down") {
      forceDown(c.id, true);
      const n = Math.max(1, Number((catalogue().config as any).probe?.down_after ?? 2));
      for (let i = 0; i < n; i++) runs.push(...(await runAlertProbes({ only: c.id })).posts);
    } else {
      forceDown(c.id, false);
      runs.push(...(await runAlertProbes({ only: c.id })).posts);
    }
    const row = (await channelRows()).rows.find((r) => r.id === c.id);
    return { id: c.id, action, posts: runs, status: row?.status, status_reason: row?.status_reason };
  });

  app.post<{ Querystring: { report?: string } }>("/alerts/channels/probe", async (req) => {
    const r = await runAlertProbes({ report: req.query.report === "1" });
    return { posts: r.posts, observed: r.observations.length, down: r.observations.filter((o) => o.failing).map((o) => o.target) };
  });
}
