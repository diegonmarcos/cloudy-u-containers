// #2149 P4 phone hosts: Cloud Store REPORTS its per-app install state here (Fetch = its update check, Download with progress and size, Install with the
// real installer result, Verify = installed versionCode == built), and Cloud C3 / the factory floor read it per phone.
//   POST /stores/phone/:host/state   Cloud Store's report. Mesh first with NO bearer (the WireGuard source is the trust), or the public c3-pvt route
//                                    with the fleet bearer (the edge sets x-auth-user); anonymous is refused.
//   GET  /stores/phone               every reporting phone with counts and staleness
//   GET  /stores/phone/:host/state   one phone: the report, its derived stages per app, the age; ETag / If-None-Match (304)
// In memory: the phone re-reports on every change and as a heartbeat, so a restart of the API heals within one interval.
import { FastifyPluginAsync } from "fastify";
import { callerOf } from "../../shared/libs/stores.ts";
import { PhoneStores, parsePhoneReport, phoneWriteAllowed, etagOf } from "../../shared/libs/phone-store.ts";

export const phoneStores = new PhoneStores();

export const registerPhoneStoreRoutes: FastifyPluginAsync = async (app) => {
  app.post<{ Params: { host: string } }>("/stores/phone/:host/state", { schema: { tags: ["stores"], summary: "#2149 Cloud Store install-state report of one phone (mesh without bearer, or the public route with the fleet bearer)" } }, async (req, reply) => {
    const caller = callerOf(req.ip, req.headers);
    if (!phoneWriteAllowed(caller)) return reply.code(403).send({ error: "the phone report needs the mesh or the fleet bearer" });
    const p = parsePhoneReport(req.body);
    if (!p.ok) return reply.code(400).send({ error: "invalid report", issues: p.errors });
    if (p.report.host !== req.params.host) return reply.code(400).send({ error: "host in the body differs from the path" });
    if (!phoneStores.allow(p.report.host)) return reply.code(429).send({ error: "at most 30 reports per phone per minute" });
    return { ok: true, via: caller.kind, ...phoneStores.ingest(p.report) };
  });

  app.get("/stores/phone", { schema: { tags: ["stores"], summary: "#2149 every phone that reports its Cloud Store install state" } }, async (req, reply) => {
    const body = { phones: phoneStores.summary() };
    const tag = etagOf(body);
    reply.header("ETag", tag).header("Cache-Control", "private, no-cache");
    if (req.headers["if-none-match"] === tag) return reply.code(304).send();
    return body;
  });

  app.get<{ Params: { host: string } }>("/stores/phone/:host/state", { schema: { tags: ["stores"], summary: "#2149 last Cloud Store report of one phone with the derived stages" } }, async (req, reply) => {
    const body = phoneStores.state(req.params.host);
    if (!body) return reply.code(404).send({ error: `no Cloud Store report from ${req.params.host}: not reported` });
    const tag = etagOf(body);
    reply.header("ETag", tag).header("Cache-Control", "private, no-cache");
    if (req.headers["if-none-match"] === tag) return reply.code(304).send();
    return body;
  });
};
