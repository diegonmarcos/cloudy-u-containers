// #2166 step 4: the ship runners are EPHEMERAL, carry their own label, run the toolchain image, and the replicas match the owner's plan.
// Usage: node test-ship-runners.mjs   (exit 0 = PASS). Each rule is proven red by a mutated copy of the declaration.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const b = JSON.parse(readFileSync(new URL("../build.json", import.meta.url), "utf8"));
const nix = readFileSync(new URL("./compose.nix", import.meta.url), "utf8");
function problems(j, compose = nix) {
  const p = []; const s = j.gha?.ship;
  if (!s) return ["gha.ship missing"];
  if (s.ephemeral !== true) p.push("gha.ship.ephemeral must be true (a persistent runner on a docker.sock host keeps one job's workspace for the next)");
  const label = (s.labels ?? "").split(",");
  if (!label.includes("oci-apps-ship")) p.push("ship runners need their own label oci-apps-ship");
  if (label.includes("oci-apps")) p.push("ship runners must not carry the label of the persistent runners (oci-apps)");
  if (!/gha-runner-ship/.test(s.image ?? "")) p.push("ship runners use the toolchain image gha-runner-ship");
  const want = { "cloudy-t-infra": 3, "cloud-me-pvt-vault": 1, "cloud-me-pvt-data": 1 };
  for (const [repo, n] of Object.entries(want)) {
    const r = s.registrations?.find((x) => x.repo_url.endsWith("/" + repo));
    if (!r || r.replicas !== n) p.push(`${repo}: replicas ${r?.replicas} != ${n}`);
  }
  const names = s.registrations.flatMap((r) => Array.from({ length: r.replicas }, (_, i) => `${r.runner_prefix}-${i + 1}`));
  if (new Set(names).size !== names.length) p.push("runner names repeat");
  if (j.gha.registrations.some((r) => names.includes(r.runner_name))) p.push("a ship runner reuses a persistent runner name");
  // every container the compose creates is declared (Ship's foreign-container gate #1886 fails a deploy that declares a name the compose does not create)
  const created = [...j.gha.registrations.map((r) => r.container_name ?? r.runner_name), ...names].sort();
  const declared = Object.values(j.containers ?? {}).map((c) => c.container_name).sort();
  if (JSON.stringify(created) !== JSON.stringify(declared)) p.push(`containers{} declares ${declared} but compose.nix creates ${created}`);
  if (!/EPHEMERAL\s*=\s*if ship\.ephemeral then "true"/.test(compose)) p.push("compose.nix does not derive EPHEMERAL from gha.ship.ephemeral");
  if (!/dockerfile_inline\s*=\s*shipDockerfile/.test(compose)) p.push("compose.nix does not build the toolchain image in CI (dockerfile_inline)");
  if (!/replaceStrings\s*\[\s*"\$"\s*\]\s*\[\s*"\$\$"\s*\]\s*shipDockerfileRaw/.test(compose)) p.push("compose.nix must double every $ of the dockerfile_inline (docker compose interpolates it; the first CI build failed on that)");
  if (!/ship-runner-start\.sh/.test(compose) || !/find "\$d" -mindepth 1/.test(compose)) p.push("ship runners must wipe HOME and the workspace at every restart (ship-runner-start.sh): the deploy ssh key, the age key and the vault checkout stay on disk otherwise");
  if (!/entrypoint\s*=\s*\[ "\/usr\/local\/bin\/ship-runner-start\.sh" \]/.test(compose) || !/command\s*=\s*\[ "\.\/bin\/Runner\.Listener"/.test(compose)) p.push("the ship runner service must set entrypoint AND command (an entrypoint override resets the image CMD)");
  if (/--version\s*\|\s*head/.test(compose.split("shipDockerfileRaw")[1] ?? "")) p.push("the Dockerfile smoke test pipes a --version into head: under pipefail the SIGPIPE fails the image build (run 50069891582)");
  for (const tool of ["jq", "rsync", "zstd", "age", "sops", "node", "gh"]) if (!new RegExp("\\b" + tool + "\\b").test(compose.split("shipDockerfile")[1] ?? "")) p.push(`toolchain image lacks ${tool}`);
  return p;
}
assert.deepEqual(problems(b), [], "declared ship runners are valid");
const mut = (f) => { const c = JSON.parse(JSON.stringify(b)); f(c); return problems(c); };
assert.ok(mut((c) => { c.gha.ship.ephemeral = false; }).length, "persistent ship runners are refused");
assert.ok(mut((c) => { c.gha.ship.labels += ",oci-apps"; }).length, "sharing the persistent label is refused");
assert.ok(mut((c) => { c.gha.ship.registrations[0].replicas = 2; }).length, "wrong replica count is refused");
assert.ok(mut((c) => { c.gha.ship.registrations[1].runner_prefix = c.gha.ship.registrations[0].runner_prefix; c.gha.ship.registrations[1].replicas = 1; }).length, "repeated names are refused");
assert.ok(problems(b, nix.replace('EPHEMERAL      = if ship.ephemeral then "true" else "false";', 'EPHEMERAL      = "false";')).length, "a compose that ignores ephemeral is refused");
assert.ok(problems(b, nix.replace("rsync --version >/dev/null", "rsync --version | head -1")).length, "a --version piped into head is refused");
assert.ok(mut((c) => { c.containers.app.container_name = "gha-runner-x"; }).length, "a declared container the compose does not create is refused (the Ship gate failure)");
assert.ok(mut((c) => { delete c.gha.registrations[0].container_name; }).length, "dropping the gha-runner container name is refused (build-gha-runner.json links and the gate depend on it)");
assert.ok(problems(b, nix.replace(/ship-runner-start\.sh/g, "x")).length, "a runner that does not wipe its HOME is refused");
assert.ok(problems(b, nix.replace('command = [ "./bin/Runner.Listener" "run" "--startuptype" "service" ];', "")).length, "an entrypoint without command is refused");
assert.ok(problems(b, nix.replace(/\bsops\b/g, "x")).length, "a toolchain without sops is refused");
assert.ok(problems(b, nix.replace("builtins.replaceStrings", "id")).length, "an undoubled $ in the dockerfile_inline is refused");
console.log("PASS test-ship-runners");
