// #1874 tester: a new session offers every proxied tool at once, so tools/list does not depend on how fast the client asks.
// Needs @modelcontextprotocol/sdk and zod (the tester installs them). Run: node --experimental-strip-types test-proxy-tools.mjs
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const HERE = dirname(fileURLToPath(import.meta.url));
const dep = (p) => import(join(HERE, "code", "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm", p));
const { McpServer } = await dep("server/mcp.js");
const { StreamableHTTPServerTransport } = await dep("server/streamableHttp.js");
const { Client } = await dep("client/index.js");
const { InMemoryTransport } = await dep("inMemory.js");

let names = ["child.a", "child.b"], reply = "v1";
const http = createServer(async (req, res) => {
  const s = new McpServer({ name: "child", version: "1" });
  for (const n of names) s.tool(n, n, {}, async () => ({ content: [{ type: "text", text: reply }] }));
  const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  await s.connect(t);
  await t.handleRequest(req, res);
});
await new Promise((r) => http.listen(0, "127.0.0.1", r));
process.env.PROXIED_MCPS = JSON.stringify({ infra: [{ name: "child", url: `http://127.0.0.1:${http.address().port}/mcp` }], user: [] });
const P = await import(join(HERE, "code", "mcp", "tools", "proxy-mcp.ts"));

async function session(register) {
  const server = new McpServer({ name: "hub", version: "1" });
  server.tool("native", "native", {}, async () => ({ content: [] }));
  await register(server);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "t", version: "1" }, { capabilities: {} });
  await client.connect(b);
  return { server, client, list: async () => (await client.listTools()).tools.map((t) => t.name).sort() };
}
let pass = 0, fail = 0;
const check = (n, c, d = "") => c ? (pass++, console.log(`PASS ${n}`)) : (fail++, console.error(`FAIL ${n} ${d}`));
const full = JSON.stringify(["child.a", "child.b", "native"]);

const first = await session(async (s) => { P.registerCachedProxiedTools(s); });
await P.registerProxiedInfraTools(first.server);
check("P1 the first session gets the child's tools when the child is reached", JSON.stringify(await first.list()) === full);
const second = await session((s) => P.registerCachedProxiedTools(s)); // no background connect has run for it
check("P2 the next session offers them at once", JSON.stringify(await second.list()) === full, JSON.stringify(await second.list()));
reply = "v2"; names = ["child.a", "child.b", "child.c"];
await P.registerProxiedInfraTools(second.server); // background pass of the session: re-dials the known child
check("P3 a call goes through the re-dialled child", (await second.client.callTool({ name: "child.a", arguments: {} })).content[0].text === "v2");
const third = await session((s) => P.registerCachedProxiedTools(s));
check("P4 a new child tool shows on the following session", (await third.list()).includes("child.c"));
http.close();
await new Promise((r) => setTimeout(r, 20));
await P.registerProxiedInfraTools(third.server);
const fourth = await session((s) => P.registerCachedProxiedTools(s));
check("P5 a child that is gone is not offered", JSON.stringify(await fourth.list()) === JSON.stringify(["native"]), JSON.stringify(await fourth.list()));
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
