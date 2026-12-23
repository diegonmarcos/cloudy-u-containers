// test-compose-render.mjs — cloudy-mail-http-to-smtp-api's compose.nix EVALUATES against the real declaration.
//
// render-dist 51266398977 (2026-12-23) went red on this service: compose.nix:28 read
// svc."cloudy-mail-http-to-smtp-api".ip or svc."http-to-smtp-proxy-api".ip, and neither key exists — gen-configs drops an
// enabled=false service from container.services, and the #1450 old name is only a legacy alias. One service that cannot
// render fails every multi-service render-dist run it is part of (a _shared fan-out carries it).
//
// This tester renders compose.nix with nix-instantiate (a pure function of { buildJson, container }: no nixpkgs fetched)
// from ../build.json and the gen-configs slice ./build-cloudy-mail-http-to-smtp-api.json (a symlink into
// ../../../1_cloud-configs/dist, resolved by per-service-tests.yml), and checks:
//   R1 it evaluates against the real declaration;
//   R2 the rendered service matches the committed dist/compose/docker-compose.yml (environment, name, image, limits);
//   R3 LISTEN_HOST follows container.services when the service is listed again (the lookup is live, not a literal);
//   R4 mutant: the old two-key lookup without a default fails to evaluate on the same declaration.
// It FAILS (never skips) when nix-instantiate or the slice is missing.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = dirname(fileURLToPath(import.meta.url));
const SVC = join(SRC, "..");
const SLICE = join(SRC, "build-cloudy-mail-http-to-smtp-api.json");
let fail = 0;
const check = (name, ok, why = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok || !why ? "" : ` — ${why}`}`);
  if (!ok) fail = 1;
};

let nixOk = true;
try { execFileSync("nix-instantiate", ["--version"], { stdio: "pipe" }); } catch { nixOk = false; }
check("R0 nix-instantiate is available (this tester evaluates, it does not grep)", nixOk, "install nix in the job");
check("R0 the gen-configs slice is readable", existsSync(SLICE), `${SLICE} does not resolve (1_cloud-configs/dist beside the checkout)`);
if (fail) { console.error("NOT GREEN"); process.exit(1); }

const nixStr = (p) => JSON.stringify(p); // a JSON string literal is a valid Nix string literal for these paths
const expr = (composeFile, sliceFile) => `
  let
    buildJson = builtins.fromJSON (builtins.readFile ${nixStr(join(SVC, "build.json"))});
    container = builtins.fromJSON (builtins.readFile ${nixStr(sliceFile)});
    r = builtins.tryEval (builtins.deepSeq (import ${nixStr(composeFile)} { inherit buildJson container; }) true);
  in if r.success then { ok = true; spec = import ${nixStr(composeFile)} { inherit buildJson container; }; } else { ok = false; }`;
// A missing attribute is not catchable by builtins.tryEval (only throw/assert are): nix-instantiate then exits non-zero.
const render = (composeFile, sliceFile = SLICE) => {
  try {
    return JSON.parse(execFileSync(
      "nix-instantiate", ["--eval", "--strict", "--json", "--expr", expr(composeFile, sliceFile)],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  } catch (e) {
    const why = String(e.stderr || e.message).split("\n").filter((l) => /error:/.test(l)).slice(-1)[0] || "nix-instantiate failed";
    return { ok: false, why: why.trim() };
  }
};

const compose = join(SRC, "compose.nix");
const real = render(compose);
check("R1 compose.nix evaluates against the real declaration", real.ok === true, real.why);

// The committed dist compose is JSON on its one non-comment line.
const distLine = readFileSync(join(SVC, "dist/compose/docker-compose.yml"), "utf8").split("\n").find((l) => l.startsWith("{"));
const dist = JSON.parse(distLine).services["http-to-smtp-proxy-api"];
const got = real.ok ? real.spec.services["http-to-smtp-proxy-api"] : {};
check("R2 environment matches the committed dist", JSON.stringify(got.environment) === JSON.stringify(dist.environment),
  `rendered ${JSON.stringify(got.environment)} vs dist ${JSON.stringify(dist.environment)}`);
for (const k of ["container_name", "image", "network_mode", "restart", "memswap_limit"]) {
  check(`R2 ${k} matches the committed dist`, got[k] === dist[k], `rendered ${got[k]} vs dist ${dist[k]}`);
}
check("R2 memory limit matches the committed dist",
  got.deploy?.resources?.limits?.memory === dist.deploy?.resources?.limits?.memory);

const t = mkdtempSync(join(tmpdir(), "smtp-render-"));
try {
  const slice = JSON.parse(readFileSync(SLICE, "utf8"));
  slice.services = { ...slice.services, "cloudy-mail-http-to-smtp-api": { ip: "10.9.8.7", vm: "gcp-proxy" } };
  writeFileSync(join(t, "slice.json"), JSON.stringify(slice));
  const listed = render(compose, join(t, "slice.json"));
  check("R3 LISTEN_HOST follows container.services when the service is listed",
    listed.ok && listed.spec.services["http-to-smtp-proxy-api"].environment.LISTEN_HOST === "10.9.8.7");

  const old = readFileSync(compose, "utf8").replace(/LISTEN_HOST = svc\."cloudy-mail-http-to-smtp-api"\.ip or "[^"]*";/,
    'LISTEN_HOST = svc."cloudy-mail-http-to-smtp-api".ip or svc."http-to-smtp-proxy-api".ip;');
  check("R4 the mutant differs from compose.nix", old !== readFileSync(compose, "utf8"));
  writeFileSync(join(t, "compose.nix"), old);
  copyFileSync(SLICE, join(t, "real.json"));
  check("R4 mutant: the old lookup without a default fails to evaluate", render(join(t, "compose.nix"), join(t, "real.json")).ok === false);
} finally {
  rmSync(t, { recursive: true, force: true });
}

if (fail) { console.error("NOT GREEN"); process.exit(1); }
console.log("compose-render: all checks pass");
