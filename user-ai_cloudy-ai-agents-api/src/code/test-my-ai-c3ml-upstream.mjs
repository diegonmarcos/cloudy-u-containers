// Tester (#2217 G5): the C3 ML Routing gateway as the agents' OpenRouter upstream, and the way back.
// Real HTTP against a scriptable fake gateway: a served answer is used (keyless, attributed); every declared fall-through
// type and a transport failure send the call to the direct path; blocked_pii and request errors are answers, never
// retried elsewhere; an empty C3ML_GATEWAY_URL asks nothing; a caller abort is rethrown; server.mjs wires it before the
// direct call and still requires the key only when it falls through; the image and the flake carry the file.
// Usage: node test-my-ai-c3ml-upstream.mjs   (cwd = src/code)
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { viaGateway, fallThroughOf, DEFAULT_FALL_THROUGH } from "./c3ml-upstream.mjs";

let failures = 0;
const check = (name, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  <- ${detail}`}`); if (!ok) failures++; };

const seen = [];
let answer = () => ({ status: 200, body: { choices: [{ message: { content: "hi" } }] } });
const srv = createServer((req, res) => {
  let b = ""; req.on("data", (c) => (b += c));
  req.on("end", () => {
    seen.push({ url: req.url, service: req.headers["x-c3-service"], purpose: req.headers["x-c3-purpose"], auth: req.headers.authorization, body: b });
    const a = answer();
    if (a.hang) return;
    res.writeHead(a.status, { "content-type": "application/json" }); res.end(JSON.stringify(a.body));
  });
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const gw = `http://127.0.0.1:${srv.address().port}/v1`;
const call = (extra = {}) => viaGateway({ gatewayUrl: gw, service: "agents-api", purpose: "agent-chat", path: "/chat/completions", body: { model: "m", messages: [] }, ...extra });

{
  const r = await call();
  check("a served answer is the answer", r.response && r.response.ok);
  check("keyless and attributed", seen[0].auth === undefined && seen[0].service === "agents-api" && seen[0].purpose === "agent-chat", JSON.stringify(seen[0]));
  check("the path is the gateway's /v1/chat/completions", seen[0].url === "/v1/chat/completions", seen[0].url);
  check("the body is the request", JSON.parse(seen[0].body).model === "m");
}
for (const t of DEFAULT_FALL_THROUGH) {
  answer = () => ({ status: t === "over_budget" ? 402 : 503, body: { error: { type: t, message: "x" } } });
  const r = await call();
  check(`${t} falls through to the direct call`, r.fallThrough === t, JSON.stringify(r));
}
for (const [t, s] of [["blocked_pii", 422], ["bad_request", 400], ["upstream_error", 502], [null, 500]]) {
  answer = () => ({ status: s, body: t ? { error: { type: t } } : { oops: 1 } });
  const r = await call();
  check(`${t ?? "an untyped 500"} is an answer, never retried elsewhere`, r.response && r.response.status === s && !r.fallThrough);
}
{
  const r = await viaGateway({ gatewayUrl: "http://127.0.0.1:9/v1", service: "agents-api", purpose: "p", path: "/chat/completions", body: {} });
  check("an unreachable gateway falls through", r.fallThrough === "network", JSON.stringify(r));
  const off = await viaGateway({ gatewayUrl: "", service: "agents-api", purpose: "p", path: "/x", body: {} });
  check("an empty C3ML_GATEWAY_URL asks nothing (switched back)", off.fallThrough === "disabled");
}
{
  answer = () => ({ hang: true });
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(), 100);
  let threw = false;
  try { await call({ signal: ctrl.signal }); } catch { threw = true; }
  check("a caller abort is rethrown, not taken for a fall-through", threw);
}
check("C3ML_FALL_THROUGH overrides the default list", JSON.stringify(fallThroughOf({ C3ML_FALL_THROUGH: "a, b" })) === '["a","b"]');
check("the default list is the declared five", fallThroughOf({}).length === 5);

const server = readFileSync(new URL("./server.mjs", import.meta.url), "utf8");
const fwd = server.slice(server.indexOf("const forward = async"));
check("forward asks the gateway before the direct call", fwd.indexOf("viaGateway(") > 0 && fwd.indexOf("viaGateway(") < fwd.indexOf("fetch(`${UP_BASE}${UP_CHAT}`"));
check("the key is required only after a fall-through", fwd.indexOf("viaGateway(") < fwd.indexOf("if (!UP_KEY) throw"));
const docker = readFileSync(new URL("./Dockerfile", import.meta.url), "utf8");
const flake = readFileSync(new URL("../flake.nix", import.meta.url), "utf8");
const compose = readFileSync(new URL("../compose.nix", import.meta.url), "utf8");
check("the image copies c3ml-upstream.mjs", /COPY [^\n]*c3ml-upstream\.mjs[^\n]*\/app\//.test(docker));
check("the flake stages c3ml-upstream.mjs", flake.includes("./code/c3ml-upstream.mjs"));
check("compose names the gateway on its mesh name and the service id", compose.includes('C3ML_GATEWAY_URL   = "http://c3-ml-routing-api.mesh.diegonmarcos.com:4190/v1"') && compose.includes('C3ML_SERVICE       = "agents-api"'));
srv.close();
console.log(failures ? `${failures} failure(s)` : "ALL GREEN");
process.exit(failures ? 1 : 0);
