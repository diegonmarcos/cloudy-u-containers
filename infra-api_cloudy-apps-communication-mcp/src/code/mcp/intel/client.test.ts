// #2214 M7 the intel methods against a fake cloud-mail-intel-api: query mapping, the thread id in the path,
// typed errors (switched_off, not_found) passed on as error results, an unreachable service said as such.
// Run: node --test client.test.ts   (no node_modules needed)
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { INTEL_METHODS, intelResult, intelUrl } from "./client.ts";

const seen: string[] = [];
const server = createServer((req, res) => {
  seen.push(req.url ?? "");
  const u = new URL(req.url ?? "/", "http://x");
  res.setHeader("content-type", "application/json");
  if (u.pathname === "/v1/search") {
    res.statusCode = 503;
    res.end(JSON.stringify({ error: { type: "switched_off", message: "search_semantic is off: use keyword search" } }));
  } else if (u.pathname === "/v1/graph/path") {
    res.end(JSON.stringify({ length: 4, hops: [] }));
  } else if (u.pathname.startsWith("/v1/graph/thread/")) {
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { type: "not_found", message: "no such thread in the graph" } }));
  } else {
    res.end(JSON.stringify({ ok: true, path: u.pathname, q: Object.fromEntries(u.searchParams) }));
  }
});

async function base(): Promise<string> {
  if (!server.listening) await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test.after(() => server.close());

test("every method maps its params to the service route, empty ones dropped", async () => {
  assert.equal(intelUrl("http://h", "mail_graph_neighbors", { node: "bob@beta.org", edge: "", depth: 2 }), "http://h/v1/graph/neighbors?node=bob%40beta.org&depth=2");
  assert.equal(intelUrl("http://h", "mail_thread", { id: "T/1 x" }), "http://h/v1/graph/thread/T%2F1%20x");
  assert.equal(intelUrl("http://h", "mail_graph_path", { a: "x", b: "y", zzz: 1 }), "http://h/v1/graph/path?a=x&b=y", "unknown params are not sent");
  assert.throws(() => intelUrl("http://h", "mail_nope", {}));
  const r = await intelResult("mail_graph_threads", { node: "gamma.net", state: "awaiting_me" }, await base());
  assert.equal(r.isError, undefined);
  const v = JSON.parse(r.content[0].text);
  assert.deepEqual(v, { ok: true, path: "/v1/graph/threads", q: { node: "gamma.net", state: "awaiting_me" } });
  assert.equal(JSON.parse((await intelResult("mail_graph_path", { a: "alice@acme.com", b: "carol@gamma.net" }, await base())).content[0].text).length, 4);
});

test("a switched-off module and a missing thread come back as typed error results", async () => {
  const off = await intelResult("mail_semantic_search", { q: "invoice", mode: "hybrid" }, await base());
  assert.equal(off.isError, true);
  assert.match(off.content[0].text, /switched off: search_semantic is off/);
  const nf = await intelResult("mail_thread", { id: "T9" }, await base());
  assert.equal(nf.isError, true);
  assert.match(nf.content[0].text, /not_found/);
  assert.ok(seen.includes("/v1/search?q=invoice&mode=hybrid"));
});

test("an unreachable service is said as such, not as an empty answer", async () => {
  const r = await intelResult("mail_graph_neighbors", { node: "x" }, "http://127.0.0.1:9", 2000);
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /unreachable/);
});

test("the mail tool exposes every intel method (enum, dispatch, schema) and compose.nix sets MAIL_INTEL_URL", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const meta = readFileSync(join(here, "..", "tools", "meta.ts"), "utf-8");
  for (const m of Object.keys(INTEL_METHODS)) {
    assert.match(meta, new RegExp(`"${m}",`), `${m} in the method enum`);
    assert.match(meta, new RegExp(`\\b${m}: handle_${m}\\b`), `${m} dispatched`);
    assert.match(meta, new RegExp(`\\b${m}: z\\.object\\(`), `${m} has a schema`);
  }
  const compose = readFileSync(join(here, "..", "..", "..", "compose.nix"), "utf-8");
  assert.match(compose, /MAIL_INTEL_URL\s*=/);
});
