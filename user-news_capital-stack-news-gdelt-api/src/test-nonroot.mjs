// #1882 tester: neither news-gdelt service (Node, Go) runs as uid 0, and the Node cache volume is owned by the uid the app
// runs as. The only root service allowed is the one-shot volume owner. Run: node test-nonroot.mjs
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const OWNER = "news-gdelt-volume-owner";
const files = {
  node: join(ROOT, "user-news_capital-stack-news-gdelt-api", "src", "compose.nix"),
  go: join(ROOT, "user-news_capital-stack-news-gdelt-go-api", "src", "compose.nix"),
};

/** The services of a compose.nix: name -> the text of its block (the attributes at four spaces under `services = {`). */
export function services(text) {
  const body = text.slice(text.indexOf("  services = {"));
  const out = {};
  for (const m of body.matchAll(/^ {4}"?([A-Za-z0-9_.${}-]+)"? = \{\n([\s\S]*?)^ {4}\}/gm)) out[m[1]] = m[2];
  return out;
}

/** Why a compose file is refused; [] when every long-running service declares a non-root uid. */
export function problems(text) {
  const out = [];
  const all = Object.entries(services(text));
  if (!all.some(([n]) => n !== OWNER)) out.push("no app service found");
  for (const [name, block] of all) {
    if (name === OWNER) continue;
    const user = block.match(/^\s*user = "([^"]*)";/m)?.[1];
    if (!user) out.push(`${name}: no explicit user`);
    else if (!/^[1-9][0-9]*(:[1-9][0-9]*)?$/.test(user)) out.push(`${name}: runs as ${user}`);
    if (/privileged\s*=\s*true/.test(block)) out.push(`${name}: privileged`);
  }
  return out;
}

let pass = 0, fail = 0;
const check = (n, c, d = "") => c ? (pass++, console.log(`PASS ${n}`)) : (fail++, console.error(`FAIL ${n} ${d}`));
const text = Object.fromEntries(Object.entries(files).map(([k, f]) => [k, readFileSync(f, "utf8")]));
for (const [k, t] of Object.entries(text)) check(`R1 ${k}: no service but the volume owner runs as uid 0`, problems(t).length === 0, problems(t).join("; "));
const appUid = services(text.node)["news-gdelt"]?.match(/user = "(\d+):/)?.[1];
const owner = services(text.node)[OWNER] ?? "";
check("R2 the volume owner gives the cache to the app uid", !!appUid && owner.includes(`chown -R ${appUid}:`) && owner.includes("news_gdelt_cache:"), `app uid ${appUid}`);
check("R3 the app waits for the volume owner to succeed", new RegExp(`depends_on = \\{ ${OWNER} = \\{ condition = "service_completed_successfully"`).test(text.node));
for (const [k, t] of Object.entries(text)) {
  check(`M ${k}: a root app is refused`, problems(t.replace(/user = "[1-9][0-9]*:[0-9]+";/g, 'user = "0:0";')).some((p) => p.includes("runs as 0:0")));
  check(`M ${k}: an app without a user is refused`, problems(t.replace(/^\s*user = "[1-9][0-9]*:[0-9]+";\n/gm, "")).some((p) => p.includes("no explicit user")));
}
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
