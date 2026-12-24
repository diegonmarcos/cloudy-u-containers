// #1835 tests of the two-route mesh transport. Run: node --experimental-strip-types test-mesh-route.mts (no network, no SDK; CI-only, nothing installed)
//   G  declared peers == configured peers, on BOTH routes (guard, against the declared WireGuard membership)
//   O  transport order: MCP, then API, then sshd; the answer names the route that served it
//   B  bearer required: no token, nothing is sent; wrong token refused; token never in output or argv
//   M  mesh-only: a peer URL outside the mesh is refused, and the phone listener binds the mesh address only (Rust source guard)
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { derive, hubsByHost } from "./gen-mesh-peers.mjs";
import { NOT_DECLARED, ROUTE_ORDER, callPeer, fleetBearer, findPeer, health, parsePeers, parseRpcBody, runWebview, WEBVIEW_TOOLS, runAppScreen, APP_SCREEN_TOOLS, peerTools, phoneBase, routeGaps, toolPath, type Deps, type Peer } from "./mcp/peers/mesh-route.ts";
import { phoneBase as coreBase } from "./mcp/tools/phone-api-core.ts";

let n = 0;
const t = async (name: string, fn: () => Promise<void> | void) => { await fn(); n++; console.log(`ok - ${name}`); };
const here = (p: string) => new URL(p, import.meta.url);
const peers = parsePeers(JSON.parse(readFileSync(here("mcp/peers/mesh-peers.json"), "utf8")));
const build = JSON.parse(readFileSync(here("../../build.json"), "utf8"));
const TOKEN = "tok-SECRET-xyz";

// where the declared membership lives: the consolidated dist of cloudy-t-infra (CI: $MULTI_SSO_JSON_DIR), or a sibling checkout
const candidates = [process.env.MESH_MEMBERSHIP_JSON, process.env.MULTI_SSO_JSON_DIR && `${process.env.MULTI_SSO_JSON_DIR}/_cloud-data-consolidated.json`,
  new URL("../../../../cloudy-t-infra/1_cloud-configs/dist/_cloud-data-consolidated.json", import.meta.url).pathname,
  new URL("../../../../../cloudy-t-infra/1_cloud-configs/dist/_cloud-data-consolidated.json", import.meta.url).pathname].filter(Boolean) as string[];
const declaredFile = candidates.find((f) => existsSync(f));

type Call = { url: string; method: string; headers: Record<string, string>; body?: string };
function deps(over: Partial<Deps> & { calls?: Call[]; status?: Record<string, number> } = {}): Deps {
  return {
    token: TOKEN,
    http: async (url, init) => {
      over.calls?.push({ url, method: init.method, headers: init.headers, body: init.body });
      const st = over.status?.[url.endsWith("/mcp") ? "mcp" : "api"] ?? 200;
      const body = url.endsWith("/mcp")
        ? JSON.stringify({ jsonrpc: "2.0", id: 1, result: JSON.parse(init.body!).method === "tools/list" ? { tools: [{ name: "a" }, { name: "b" }] } : { content: [{ type: "text", text: "via-mcp" }] } })
        : "via-api";
      return { status: st, text: async () => body };
    },
    ssh: over.ssh ?? (async () => "via-sshd"),
    now: () => 1000,
  };
}
const one: Peer = peers.find((p) => p.kind === "phone")!;

await t("G declared peers == peers configured on the sshd route AND the MCP route", () => {
  assert.ok(declaredFile, "the declared mesh membership (cloudy-t-infra consolidated dist) must be reachable: set MESH_MEMBERSHIP_JSON");
  const cfg = JSON.parse(readFileSync(declaredFile!, "utf8"));
  const wg = cfg.native.wireguard;
  const declared = [...wg.peers.filter((p: any) => p.role !== "standby" && p.wg_ip).map((p: any) => p.name), ...Object.keys(wg.clients)].sort(); // #2166 a standby member has no mesh address and is not a route target
  assert.ok(declared.length >= 8, "the mesh has VMs and clients");
  assert.deepEqual(peers.map((p) => p.id).sort(), declared, "mesh-peers.json drifted from the declared membership: node gen-mesh-peers.mjs <consolidated>");
  const readBuild = (dir: string) => { try { return JSON.parse(readFileSync(here(`../../../${dir}/build.json`), "utf8")); } catch { return null; } };
  assert.deepEqual(derive(cfg, build, hubsByHost(readBuild)).peers, peers, "mesh-peers.json is not what the generator derives");
  for (const p of peers) assert.deepEqual(routeGaps(p), [], `${p.id} lacks a route`);
  const sshd = peers.filter((p) => p.ssh.hosts.length).map((p) => p.id).sort();
  const mcp = peers.filter((p) => p.mcp?.url).map((p) => p.id).sort();
  assert.deepEqual(sshd, declared); assert.deepEqual(mcp, peers.filter((p) => p.kind !== "vm" || p.mcp).map((p) => p.id).sort());
  for (const ph of build.ssh.phones) { const p = peers.find((x) => x.id === ph.wg_client)!; assert.equal(p.kind, "phone"); assert.ok(p.ssh.hosts.includes(ph.alias), `${ph.alias} doors kept`); }
});

await t("G a peer missing either route is reported", () => {
  assert.deepEqual(routeGaps({ ...one, ssh: { hosts: [] } }), ["sshd route"]);
  assert.equal(routeGaps({ ...one, mcp: { url: "http://8.8.8.8:8004" } }).length, 1);
});

await t("O the order is MCP, API, sshd", () => assert.deepEqual([...ROUTE_ORDER], ["mcp", "api", "sshd"]));

await t("#2277 an image block of the phone's answer is passed through, not flattened into the text", async () => {
  const image = { type: "image", data: "QUJD", mimeType: "image/jpeg" };
  const d = deps({});
  d.http = async () => ({ status: 200, text: async () => JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [image, { type: "text", text: "screen 1x1" }] } }) });
  const r = await callPeer(one, "peers.screencap", {}, d, "mcp");
  assert.equal(r.text, "screen 1x1"); assert.deepEqual(r.images, [image]);
});

await t("O MCP answers: it serves, and only MCP was tried", async () => {
  const calls: Call[] = [];
  const r = await callPeer(one, "endpoints_mesh", {}, deps({ calls }));
  assert.equal(r.route, "mcp"); assert.equal(r.text, "via-mcp"); assert.deepEqual(r.tried, [{ route: "mcp", ok: true }]);
  assert.ok(calls.every((c) => c.url === `${one.mcp.url}/mcp` && c.method === "POST"));
});

await t("O MCP down: the API serves; both down: sshd serves; the route is reported each time", async () => {
  const a = await callPeer(one, "endpoints_mesh", {}, deps({ status: { mcp: 404 } }));
  assert.equal(a.route, "api"); assert.deepEqual(a.tried.map((x) => x.route), ["mcp", "api"]);
  let script = "";
  const s = await callPeer(one, "endpoints_mesh", {}, deps({ status: { mcp: 503, api: 503 }, ssh: async (_h, sc) => { script = sc; return "via-sshd"; } }));
  assert.equal(s.route, "sshd"); assert.deepEqual(s.tried.map((x) => x.route), ["mcp", "api", "sshd"]);
  assert.ok(script.includes(`${one.mcp.url}/endpoints/mesh`));
  const none = callPeer(one, "endpoints_mesh", {}, deps({ status: { mcp: 503, api: 503 }, ssh: async () => { throw new Error("refused"); } }));
  await assert.rejects(none, /no route served endpoints_mesh.*mcp: .*api: .*sshd: /);
});

await t("O sshd tries each door of a phone in order", async () => {
  const seen: string[] = [];
  await callPeer(one, "ipc_index", {}, deps({ ssh: async (h) => { seen.push(h); if (seen.length < 2) throw new Error("closed"); return "ok"; } }), "sshd");
  assert.deepEqual(seen, one.ssh.hosts.slice(0, 2));
});

await t("B no bearer needed on the mesh (#2156): no token still calls, with no Authorization header; a token is only an Authorization header, never in an error, argv or the ssh host", async () => {
  const calls: Call[] = []; let sshCalled = false;
  await callPeer(one, "ipc_index", {}, { ...deps({ calls, ssh: async () => { sshCalled = true; return ""; } }), token: "" });
  assert.ok(calls.length > 0 && calls.every((c) => c.headers.authorization === undefined), "no token: no Authorization header is sent"); assert.equal(sshCalled, false);
  const c2: Call[] = [];
  await callPeer(one, "ipc_index", {}, deps({ calls: c2 }));
  assert.ok(c2.every((c) => c.headers.authorization === `Bearer ${TOKEN}` && !c.url.includes(TOKEN) && !(c.body ?? "").includes(TOKEN)));
  const hosts: string[] = [];
  await callPeer(one, "ipc_index", {}, deps({ status: { mcp: 500, api: 500 }, ssh: async (h, sc) => { hosts.push(h); assert.ok(sc.includes(TOKEN) && !h.includes(TOKEN)); return "x"; } }));
  const d = deps({ status: { mcp: 401, api: 401 }, ssh: async () => { throw new Error(`denied ${TOKEN}`); } });
  await assert.rejects(callPeer(one, "ipc_index", {}, d), (e: Error) => !e.message.includes(TOKEN) && /bearer was refused/.test(e.message));
  assert.equal(fleetBearer({ SUPERAPP_FLEET_TOKEN: "${SUPERAPP_FLEET_TOKEN}" } as any), "");
  assert.equal(fleetBearer({ PHONE_FLEET_TOKEN: "abc" } as any), "abc");
});

await t("M mesh only: a non-mesh peer URL is refused before anything is sent, and phoneBase agrees with phone-api-core", async () => {
  const calls: Call[] = [];
  for (const bad of ["https://example.com", "http://8.8.8.8:8004", "http://127.0.0.1:8004", "http://0.0.0.0:8004", "http://10.2.0.9:8004", "http://u:p@10.0.0.9:8004", "http://10.0.0.9:8004/x"]) {
    await assert.rejects(callPeer({ ...one, mcp: { url: bad } }, "ipc_index", {}, deps({ calls })), /no route served/);
    assert.equal(phoneBase({ PHONE_MESH_URL: bad }).ok, false, bad);
    assert.equal(phoneBase({ PHONE_MESH_URL: bad }).ok, coreBase({ PHONE_MESH_URL: bad }).ok, bad);
  }
  assert.equal(calls.length, 0);
  for (const good of ["http://10.0.0.10:8004", "http://10.1.0.9:8004", "http://a37.mesh.diegonmarcos.com:8004"]) assert.equal(phoneBase({ PHONE_MESH_URL: good }).ok, coreBase({ PHONE_MESH_URL: good }).ok);
  for (const p of peers) { if (p.mcp) assert.ok(phoneBase({ PHONE_MESH_URL: p.mcp.url }).ok, p.id); if (p.api) assert.ok(phoneBase({ PHONE_MESH_URL: p.api.url }).ok, p.id); }
});

await t("M the phone's mcp endpoint sits behind the bearer gate and the mesh-only bind (Rust source guard)", () => {
  const f = [new URL("../../../../cloudy-u-android/ac_cloud-c3-webserver/server/src/meshlogs.rs", import.meta.url).pathname, new URL("../../../../../cloudy-u-android/ac_cloud-c3-webserver/server/src/meshlogs.rs", import.meta.url).pathname].find((x) => existsSync(x));
  if (!f) { console.log("  (cloudy-u-android not checked out here: the Rust tests cover it)"); return; }
  const src = readFileSync(f, "utf8");
  const route = src.slice(src.indexOf("pub fn route("), src.indexOf("pub fn start("));
  assert.ok(route.indexOf("authorize(") >= 0 && route.indexOf("authorize(") < route.indexOf("meshmcp::MCP_PATH"), "the bearer gate precedes /mcp");
  assert.ok(src.includes("TcpListener::bind((addr, m.port))") && src.includes("mm.is_mesh(ip)") && src.includes("m.check_bind()?"), "mesh-only bind and peer filter");
});

await t("tool paths: the API route is the same path the MCP tool maps to, and arguments are refused when unsafe", () => {
  assert.equal(toolPath("app_logs", { app: "calc", n: 99999, errors: true }), "/ipc/calc/logs?n=2000&errors=1");
  for (const bad of ["../x", "a/b", "a b", ""]) assert.throws(() => toolPath("app_logs", { app: bad }));
  assert.throws(() => toolPath("shell"));
});

await t("health: every declared peer is a row; a peer that answers nothing is shown with its flags false; this never throws", async () => {
  const dead: Deps = { token: TOKEN, http: async () => { throw new Error("timeout"); }, ssh: async () => { throw new Error("closed"); }, now: () => 5 };
  const rows = await health(peers, dead);
  assert.deepEqual(rows.map((r) => r.peer), peers.map((p) => p.id));
  assert.ok(rows.every((r) => !r.sshd_up && r.mcp_up !== true && r.api_up !== true && r.tool_count === null && r.last.sshd?.at === 5));
  assert.ok(rows.filter((r) => peers.find((p) => p.id === r.peer)!.mcp).every((r) => r.mcp_up === false && r.last.mcp?.ok === false), "a declared MCP that does not answer is down");
  const live = await health([one], deps());
  assert.deepEqual([live[0].sshd_up, live[0].mcp_up, live[0].api_up, live[0].tool_count], [true, true, true, 2]);
  assert.equal(live[0].last.api?.ok, true);
  const half = await health([one], { ...deps(), ssh: async () => { throw new Error("sshd closed"); } });
  assert.deepEqual([half[0].sshd_up, half[0].mcp_up], [false, true], "sshd closed, MCP still serves");
});

await t("health (#2110): a peer whose routes and first ssh door hang costs one deadline, not 30 s per door; the second door answers", async () => {
  process.env.MESH_HEALTH_PROBE_MS = "150";
  try {
    const hang = new Promise<never>(() => {});
    const twoDoors: Peer = { id: "vm-x", kind: "vm", wg_ip: "10.0.0.9", ssh: { hosts: ["door-a", "door-b"] }, mcp: { url: "http://10.0.0.9:3112" }, api: { url: "http://10.0.0.9:8082", path: "/health" } };
    const t0 = Date.now();
    const rows = await health([twoDoors], { token: TOKEN, http: () => hang, ssh: (h) => (h === "door-a" ? hang : Promise.resolve("ok")), now: () => 7 });
    assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0} ms`);
    assert.deepEqual([rows[0].sshd_up, rows[0].mcp_up, rows[0].api_up], [true, false, false], "door-b answers while door-a hangs; the hung HTTP routes are down, not waited for");
    assert.match(rows[0].last.mcp?.detail ?? "", /no answer within/);
    const dead = await health([twoDoors], { token: TOKEN, http: () => hang, ssh: () => hang, now: () => 7 });
    assert.equal(dead[0].sshd_up, false);
    assert.ok(Date.now() - t0 < 3000);
  } finally { delete process.env.MESH_HEALTH_PROBE_MS; }
});

await t("health: a route the peer does not declare is \"not declared\", never down; a declared VM hub route probes its own origin and path (#1835)", async () => {
  const calls: Call[] = [];
  const vmHub: Peer = { id: "vm-a", kind: "vm", wg_ip: "10.0.0.6", ssh: { hosts: ["vm-a"] }, mcp: { url: "http://10.0.0.6:3112" }, api: { url: "http://10.0.0.6:8082", path: "/health" } };
  const vmBare: Peer = { id: "vm-b", kind: "vm", wg_ip: "10.0.0.3", ssh: { hosts: ["vm-b"] }, mcp: null, api: null };
  const rows = await health([vmHub, vmBare], deps({ calls }));
  assert.deepEqual([rows[0].mcp_up, rows[0].api_up, rows[0].tool_count], [true, true, 2]);
  assert.deepEqual([rows[1].mcp_up, rows[1].api_up, rows[1].tool_count, rows[1].sshd_up], [NOT_DECLARED, NOT_DECLARED, null, true]);
  assert.ok(calls.some((c) => c.url === "http://10.0.0.6:3112/mcp") && calls.some((c) => c.method === "GET" && c.url === "http://10.0.0.6:8082/health"), "the declared origins and health path are what is probed");
  assert.ok(calls.every((c) => !c.url.includes("10.0.0.3")) && calls.every((c) => !c.url.endsWith(":8004/endpoints/mesh") || c.url.startsWith("http://10.0.0.6") === false), "an undeclared route sends no request");
  assert.deepEqual(routeGaps(vmBare), [], "not declared is not a gap");
  // a declared route that fails is down (false), not "not declared"
  const dead = await health([vmHub], { ...deps(), http: async () => { throw new Error("refused"); } });
  assert.deepEqual([dead[0].mcp_up, dead[0].api_up], [false, false]);
  // the real declared membership: no VM is probed on the phone listener port
  assert.ok(peers.filter((p) => p.kind === "vm").every((p) => !(p.mcp?.url ?? "").endsWith(":8004") && !(p.api?.url ?? "").endsWith(":8004")));
  assert.ok(peers.filter((p) => p.id === "oci-apps").every((p) => p.mcp?.url === "http://10.0.0.6:3112" && p.api?.path === "/health"));
});

// #2072 a Streamable HTTP MCP (the oci-apps hub, the phones) answers a POST as SSE: `event: message` / `data: {...}`
function sseDeps(shape: "sse" | "json", calls: Call[] = []): Deps {
  return {
    token: TOKEN,
    http: async (url, init) => {
      calls.push({ url, method: init.method, headers: init.headers, body: init.body });
      const req = JSON.parse(init.body ?? "{}");
      const result = req.method === "tools/list" ? { tools: [{ name: "x" }, { name: "y" }, { name: "z" }] } : req.method === "initialize" ? { protocolVersion: "2025-03-26", capabilities: {} } : { content: [{ type: "text", text: "via-sse" }] };
      const msg = JSON.stringify({ jsonrpc: "2.0", id: req.id, result });
      const body = shape === "json" ? msg : `: keep-alive\r\n\r\nevent: message\r\nid: 7\r\ndata: ${msg}\r\n\r\n`;
      return { status: 200, text: async () => body, headers: { get: (h: string) => (h.toLowerCase() === "mcp-session-id" ? "sess-1" : null) } };
    },
    ssh: async () => "via-sshd",
    now: () => 1000,
  };
}

await t("#2072 parseRpcBody reads a plain JSON body and an SSE body (multi-line data, CRLF, keep-alives, notifications before the reply)", () => {
  const reply = { jsonrpc: "2.0", id: 5, result: { tools: [{ name: "a" }] } };
  assert.deepEqual(parseRpcBody(JSON.stringify(reply), 5), reply);
  assert.deepEqual(parseRpcBody(`event: message\ndata: ${JSON.stringify(reply)}\n\n`, 5), reply);
  const note = JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: {} });
  assert.deepEqual(parseRpcBody(`: ping\r\n\r\nevent: message\r\ndata: ${note}\r\n\r\nevent: message\r\ndata: {"jsonrpc":"2.0",\r\ndata: "id":5,"result":{"tools":[{"name":"a"}]}}\r\n\r\n`, 5), reply);
  const r = (id: number) => `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result: { n: id } })}\n\n`;
  assert.deepEqual(parseRpcBody(r(4) + r(5) + r(6), 5).result, { n: 5 }); // the reply to OUR request id, not the first or last one
  assert.throws(() => parseRpcBody("event: message\ndata: \n\n", 1), /no JSON-RPC response/);
});

await t("#2072 health and peerTools: mcp_up true and tool_count from tools/list for BOTH response shapes; Accept names both; the session id is sent back", async () => {
  const vm: Peer = { id: "vm-sse", kind: "vm", wg_ip: "10.0.0.6", ssh: { hosts: ["vm-sse"] }, mcp: { url: "http://10.0.0.6:3112" }, api: null };
  for (const shape of ["sse", "json"] as const) {
    const calls: Call[] = [];
    const [row] = await health([vm], sseDeps(shape, calls));
    assert.equal(row.mcp_up, true, `${shape}: ${JSON.stringify(row.last.mcp)}`);
    assert.equal(row.tool_count, 3, shape);
    const mcp = calls.filter((c) => c.url.endsWith("/mcp"));
    assert.deepEqual(mcp.map((c) => JSON.parse(c.body!).method), ["initialize", "tools/list"]);
    assert.ok(mcp.every((c) => /application\/json/.test(c.headers.accept) && /text\/event-stream/.test(c.headers.accept)));
    assert.equal(mcp[0].headers["mcp-session-id"], undefined);
    assert.equal(mcp[1].headers["mcp-session-id"], "sess-1");
    assert.equal((await peerTools(vm, sseDeps(shape))).length, 3);
  }
  // the phone tools route (callPeer over MCP) reads the SSE shape too
  const phone = peers.find((p) => p.kind === "phone" && p.mcp)!;
  assert.equal((await callPeer(phone, "endpoints_mesh", {}, sseDeps("sse"), "mcp")).text, "via-sse");
});

await t("findPeer by id or mesh address; unknown lists the declared", () => {
  assert.equal(findPeer(peers, "SAMSUNG-A37").id, "samsung-a37");
  assert.equal(findPeer(peers, "10.0.0.10").id, "samsung-a37");
  assert.throws(() => findPeer(peers, "nope"), /declared peers are/);
});

await t("#2156 every phone tool the router sends (peers.*) is one the phone's mesh MCP serves (mirror of ac_cloud-c3-webserver server/src/peers.rs ROUTER_TOOLS, held by its cargo test)", async () => {
  const PHONE_SERVES = ["peers.apps", "peers.logcat", "peers.crashes", "peers.docs", "peers.wake", "peers.call", "peers.shell", "peers.logcat_full",
    "peers.grant", "peers.force_stop", "peers.input", "peers.screencap", "peers.adb_pair", "peers.adb_autoconnect", "peers.adb_status"];
  const src = readFileSync(new URL("./mcp/tools/peers-control.ts", import.meta.url), "utf8");
  const sent = [...src.matchAll(/^\s{2}tool\(\s*\n\s*"(peers\.[a-z_]+)"/gm)].map((m) => m[1]);
  assert.ok(sent.length >= 15, `found the router's phone tools: ${sent.length}`);
  assert.deepEqual([...sent].sort(), [...PHONE_SERVES].sort(), "the router's phone tools and the phone's served tools are the same set");
});

// #2261 the WebView engine tools: each is listed (registered as peers.<name>), forwarded over the phone's MCP only, and a silent phone says so
const registered = (src: string) => [...src.matchAll(/^\s*tool\("peers\.([a-z_]+)"/gm)].map((m) => m[1]).sort();
const webviewSrc = readFileSync(here("mcp/tools/peers-webview.ts"), "utf8");
const listed = (src: string) => assert.deepEqual(registered(src), [...WEBVIEW_TOOLS].sort(), "every WebView tool is listed, and no other");

await t("WebView: every tool is registered, the registry calls the registration, and a dropped one is caught (mutant)", () => {
  listed(webviewSrc);
  assert.match(readFileSync(here("mcp/factory.ts"), "utf8"), /^\s*registerPeersWebviewTools\(s\);/m);
  for (const name of WEBVIEW_TOOLS) assert.throws(() => listed(webviewSrc.replace(`tool("peers.${name}"`, "skip(")), `mutant without ${name} survived`);
});

const phonePeer = peers.find((p) => p.kind === "phone")!;
await t("WebView: the call is the phone's own tool over MCP, a goal waits no longer than the request, an offline phone is named", async () => {
  const calls: Call[] = [];
  await runWebview("webview_tabs", { engine: "webbrain" }, phonePeer.id, peers, deps({ calls }));
  assert.deepEqual(JSON.parse(calls[0].body!).params, { name: "webview_tabs", arguments: { engine: "webbrain" } });
  assert.ok(calls[0].url.endsWith("/mcp") && calls.length === 1);
  await runWebview("opendive_run_goal", { goal: "g", wait_ms: 600000 }, phonePeer.id, peers, deps({ calls }));
  assert.equal(JSON.parse(calls[1].body!).params.arguments.wait_ms, 30000);
  const offline = { ...deps(), http: async () => { throw new Error("connect ETIMEDOUT"); }, ssh: async () => { throw new Error("ssh must not be tried"); } };
  await assert.rejects(runWebview("webview_tabs", {}, phonePeer.id, peers, offline), /^Error: phone unreachable: .*ETIMEDOUT/);
});

// #2300 one app's own screen: listed, forwarded under its peers.* name over the phone's MCP only
await t("app screen: every tool is registered (mutant) and the call is the phone's own peers.* tool over MCP", async () => {
  const src = readFileSync(here("mcp/tools/peers-app.ts"), "utf8");
  const has = (x: string) => assert.deepEqual(registered(x), [...APP_SCREEN_TOOLS].sort());
  has(src);
  assert.match(readFileSync(here("mcp/factory.ts"), "utf8"), /^\s*registerPeersAppTools\(s\);/m);
  for (const name of APP_SCREEN_TOOLS) assert.throws(() => has(src.replace(`tool("peers.${name}"`, "skip(")), `mutant without ${name} survived`);
  const calls: Call[] = [];
  await runAppScreen("app_screenshot", { app: "calc" }, phonePeer.id, peers, deps({ calls }));
  assert.deepEqual(JSON.parse(calls[0].body!).params, { name: "peers.app_screenshot", arguments: { app: "calc" } });
  assert.ok(calls[0].url.endsWith("/mcp") && calls.length === 1);
});

console.log(`${n} passed`);
