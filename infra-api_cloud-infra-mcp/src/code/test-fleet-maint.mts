// #2404 fleet maintenance tools: declaration and router access, never print secrets, prune safety, drift fixture, preflight formula,
// ship.dispatch auth-plane refusal. Every safety rule is proven by a planted mutant of the core that must turn its check red.
// No network, no SDK. Run: node --experimental-strip-types test-fleet-maint.mts
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const at = (p: string) => new URL(p, import.meta.url);
const DECL = JSON.parse(readFileSync(at("./mcp/fleet-maint/decl.json"), "utf8"));
const CORE_URL = at("./mcp/fleet-maint/core.ts");

// random per run: nothing secret-shaped is written in this file
const SECRETS = { GITHUB_TOKEN: randomUUID(), GITEA_ADMIN_PASSWORD: randomUUID() };
const BASIC = Buffer.from(`root:${SECRETS.GITEA_ADMIN_PASSWORD}`).toString("base64");
const ENV = { ...SECRETS, GITEA_ADMIN_USER: "root", GITEA_URL: "http://gitea", OCI_TENANCY: "ocid1.tenancy.fake" };

const TOPOLOGY = {
  vms: { "vm-1": { image_gc: { job_images: ["alpine/git"] }, gha: { min_free_gb: 12 } } },
  services: {
    web: { vm: "vm-1", folder: "a_web", containers: { app: { container_name: "web", image: "ghcr.io/x/web:latest" } } },
    api: { vm: "vm-1", folder: "a_api", containers: { app: { container_name: "api", image: "ghcr.io/x/api:latest" } } },
    lazy: { vm: "vm-1", folder: "a_lazy", on_demand: true, containers: { app: { container_name: "lazy", image: "ghcr.io/x/lazy:latest" } } },
    gone: { vm: "vm-1", folder: "a_gone", containers: { app: { container_name: "gone" } } },
    off: { vm: "vm-1", folder: "a_off", enabled: false, containers: { app: { container_name: "off" } } },
    other: { vm: "vm-2", folder: "a_other", containers: { app: { container_name: "other" } } },
    authelia: { vm: "vm-1", folder: "infra-sec_authelia", containers: { app: { container_name: "authelia" } } },
  },
};

const sha = (c: string) => `sha256:${c.repeat(64)}`;
// a: running web. b: stopped declared api. c: stopped undeclared. d: unused. e: declared job image. f: on-demand image, no container.
const LISTING = [
  "@@TAGS",
  `ghcr.io/x/web\tlatest\t${sha("a")}`, `ghcr.io/x/api\tlatest\t${sha("b")}`, `tmp/old\tv1\t${sha("c")}`,
  `ghcr.io/x/unused\told\t${sha("d")}`, `alpine/git\tlatest\t${sha("e")}`, `ghcr.io/x/lazy\tlatest\t${sha("f")}`,
  "@@META",
  ..."abcdef".split("").map((c, i) => `${sha(c)}\t${(6 - i) * 1000}\t2026-12-01T00:00:00Z`),
  "@@PS",
  `/web\trunning\t${sha("a")}\tghcr.io/x/web`, `/api\texited\t${sha("b")}\tghcr.io/x/api`, `/scratch\texited\t${sha("c")}\ttmp/old`,
  "@@END",
].join("\n");

const PS = ["@@PS", "web\trunning\tUp 2 days", "api\texited\tExited (0)", "paca-web\trunning\tUp 1 day", "authelia\trunning\tUp", "@@END"].join("\n");

function fakes(over: any = {}) {
  const log = { ssh: [] as string[], oci: [] as string[][], fetch: [] as { url: string; method: string; body?: string }[], audit: [] as string[][] };
  const reply = (body: unknown, status = 200) => ({ ok: status < 300, status, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });
  const deps: any = {
    decl: DECL, env: ENV, topology: () => TOPOLOGY,
    vm: () => ({ id: "vm-1", alias: "vm1" }),
    ssh: async (_v: string, cmd: string) => {
      log.ssh.push(cmd);
      const stdout = cmd.includes("@@TAGS") ? (over.listing ?? LISTING) : cmd.includes("@@RESULT") ? "@@BEFORE\n100\n@@RESULT\nremoved x\n@@AFTER\n700\n"
        : cmd.includes("@@BURSTS") ? "@@DF\n147456 40000\n@@BURSTS\n3000 vm=oci-apps era=split\n@@END\n"
        : cmd.includes("@@DOCKER") ? "@@DF\nFilesystem 1B-blocks Used Available Use% Mounted\n/dev/sda1 100 40 60 40% /\n@@ROOTK\n20971520\n@@DOCKER\nImages 3\n@@DIRS\nroot /var/log\n500\t/var/log\n300\t/var/log/journal\n@@END\n" : PS;
      return { ok: true, stdout, stderr: "" };
    },
    oci: async (args: string[]) => {
      log.oci.push(args);
      return { ok: true, stdout: args.includes("list") ? JSON.stringify({ data: [{ id: "s1", "email-address": "me@example.com", reason: "HARDBOUNCE" }] }) : "", stderr: "" };
    },
    fetch: async (url: string, init: any = {}) => {
      log.fetch.push({ url, method: init.method ?? "GET", body: init.body });
      if (over.fetch) return over.fetch(url, init);
      if (url.includes("ship-auth-plane")) return reply({ services: ["infra-sec_authelia"] });
      if (url.includes("/contents/.github")) return reply('SHIP_OS_RESERVE_GB: "16"\nSHIP_BURST_GB: "4"\nSHIP_BURST_SAMPLES: "10"\nSHIP_BURST_MARGIN_GB: "1"');
      if (url.includes("/dispatches")) return reply({ workflow_run_id: 42 });
      if (url.includes("/tokens")) return init.method === "DELETE" ? reply("", 204) : reply([{ id: 7, name: "ci", scopes: ["read:repository"], sha1: "deadbeefTOKENVALUE", token_last_eight: "abcd1234" }, { id: 8, name: "keep", scopes: [] }]);
      return reply("not found", 404);
    },
    audit: (...a: string[]) => log.audit.push(a),
    sleep: async () => {},
    ...over.deps,
  };
  return { deps, log };
}

const json = (r: any) => JSON.parse(r.content[0].text);
const text = (r: any) => r.content[0].text as string;
const EXTRA = { requestInfo: { headers: { "remote-user": "diego" } } };

/** The safety checks, run against the real core and against every mutant of it. */
const CHECKS: Record<string, (core: any) => Promise<void>> = {
  "prune is a dry run by default and removes nothing": async (c) => {
    const { deps, log } = fakes();
    const r = json(await c.createHandlers(deps).prune({ vm: "vm1" }, EXTRA));
    assert.equal(r.dry_run, true);
    assert.equal(log.ssh.filter((x) => x.includes("docker rmi")).length, 0);
  },
  "prune keep=running removes only unused and undeclared-stopped images": async (c) => {
    const { deps } = fakes();
    const r = json(await c.createHandlers(deps).prune({ vm: "vm1" }, EXTRA));
    assert.deepEqual(r.remove.map((i: any) => i.id).sort(), [sha("c"), sha("d")]);
  },
  "a running container's image is never removed, whatever is asked": async (c) => {
    for (const keep of ["running", "declared"]) {
      const { deps, log } = fakes();
      await c.createHandlers(deps).prune({ vm: "vm1", keep, dry_run: false, include_stopped_declared: true }, EXTRA);
      const rm = log.ssh.find((x) => x.includes("docker rmi"))!;
      assert.ok(rm && !rm.includes("ghcr.io/x/web") && !rm.includes(sha("a")), rm);
    }
  },
  "a stopped declared service keeps its image unless asked": async (c) => {
    const ids = async (inc: boolean) => json(await c.createHandlers(fakes().deps).prune({ vm: "vm1", include_stopped_declared: inc }, EXTRA)).remove.map((i: any) => i.id);
    assert.ok(!(await ids(false)).includes(sha("b")));
    assert.ok((await ids(true)).includes(sha("b")));
  },
  "declared job and on-demand images survive": async (c) => {
    const r = json(await c.createHandlers(fakes().deps).prune({ vm: "vm1", include_stopped_declared: true }, EXTRA));
    for (const x of ["e", "f"]) assert.ok(!r.remove.some((i: any) => i.id === sha(x)), x);
  },
  "a cut listing removes nothing": async (c) => {
    const { deps, log } = fakes({ listing: LISTING.split("/api\texited")[0] });
    const r = await c.createHandlers(deps).prune({ vm: "vm1", dry_run: false }, EXTRA);
    assert.ok(r.isError);
    assert.equal(log.ssh.filter((x) => x.includes("docker rmi")).length, 0);
  },
  "no output carries a secret": async (c) => {
    // the backend echoes the Authorization header back in its error
    const echo = fakes({ fetch: async (_u: string, init: any) => ({ ok: false, status: 401, text: async () => `bad credentials ${init.headers.Authorization} ${SECRETS.GITEA_ADMIN_PASSWORD}` }) });
    const h = c.createHandlers(echo.deps);
    for (const r of [await h.giteaTokens({ action: "list" }, EXTRA), await h.shipDispatch({ services: "web", owner_approved_auth_plane: true, dry_run: false }, EXTRA)]) {
      const all = text(r) + JSON.stringify(echo.log.audit);
      for (const s of [...Object.values(SECRETS), BASIC]) assert.ok(!all.includes(s), `secret in output: ${all}`);
    }
  },
  "gitea list never returns a token value": async (c) => {
    const out = text(await c.createHandlers(fakes().deps).giteaTokens({ action: "list" }, EXTRA));
    assert.ok(!out.includes("deadbeefTOKENVALUE") && !out.includes("abcd1234"), out);
  },
  "gitea delete is dry by default and deletes only the names given": async (c) => {
    const dry = fakes();
    await c.createHandlers(dry.deps).giteaTokens({ action: "delete", name: ["ci"] }, EXTRA);
    assert.equal(dry.log.fetch.filter((f) => f.method === "DELETE").length, 0);
    const real = fakes();
    await c.createHandlers(real.deps).giteaTokens({ action: "delete", name: ["ci"], dry_run: false }, EXTRA);
    assert.deepEqual(real.log.fetch.filter((f) => f.method === "DELETE").map((f) => f.url.split("/").pop()), ["7"]);
  },
  "suppression remove is dry by default": async (c) => {
    const { deps, log } = fakes();
    const r = json(await c.createHandlers(deps).suppressions({ action: "remove", address: "me@example.com" }, EXTRA));
    assert.equal(r.dry_run, true);
    assert.ok(!log.oci.some((a) => a.includes("delete")));
  },
  "ship.dispatch refuses the auth plane without the flag": async (c) => {
    for (const services of ["infra-sec_authelia", "authelia", "web,authelia"]) {
      const { deps, log } = fakes();
      const r = await c.createHandlers(deps).shipDispatch({ services, dry_run: false }, EXTRA);
      assert.ok(r.isError, services);
      assert.equal(log.fetch.filter((f) => f.method === "POST").length, 0, services);
    }
    const ok = fakes();
    const r = json(await c.createHandlers(ok.deps).shipDispatch({ services: "authelia", dry_run: false, owner_approved_auth_plane: true }, EXTRA));
    assert.equal(r.run_id, 42);
  },
  "ship.dispatch with an unreadable auth-plane list dispatches nothing": async (c) => {
    const { deps, log } = fakes({ fetch: async () => ({ ok: false, status: 500, text: async () => "boom" }) });
    const r = await c.createHandlers(deps).shipDispatch({ services: "web", dry_run: false }, EXTRA);
    assert.ok(r.isError);
    assert.equal(log.fetch.filter((f) => f.method === "POST").length, 0);
  },
  "ship.dispatch is a dry run by default": async (c) => {
    const { deps, log } = fakes();
    const r = json(await c.createHandlers(deps).shipDispatch({ services: "web" }, EXTRA));
    assert.equal(r.dry_run, true);
    assert.equal(log.fetch.filter((f) => f.method === "POST").length, 0);
  },
  "drift against the fixture": async (c) => {
    const r = json(await c.createHandlers(fakes().deps).drift({ vm: "vm1" }, EXTRA));
    assert.deepEqual(r.live_not_declared.map((x: any) => x.name), ["paca-web"]);
    assert.deepEqual(r.declared_not_live, ["gone", "lazy"]);
    assert.deepEqual(r.stopped.map((x: any) => x.name), ["api"]);
  },
  "runner preflight is the Ship's formula": async (c) => {
    const k = DECL.ship.preflight;
    // (147456 - 16*1024)*5% rounded up = 6554; one job measured: warn-only, assumed 4 GiB burst, 1 GiB margin
    const few = c.runnerPreflight(147456, 9000, ["3000 vm=oci-apps era=split"], k);
    assert.deepEqual([few.reserve_mib, few.burst_mib, few.need_mib, few.verdict], [6554, 4096, 11674, "warn-only"]);
    const many = [...Array(10).fill("2000 vm=oci-apps era=split"), "9000 before=1 kind=import era=split", "20000 vm=x"];
    const m = c.runnerPreflight(147456, 16000, many, k);
    // 10 split oci-apps legs: only the split records decide (9000), the old 20000 no longer does
    assert.deepEqual([m.burst_mib, m.need_mib, m.verdict], [9000, 16578, "refuse"]);
    assert.equal(c.runnerPreflight(147456, 16578, many, k).verdict, "pass");
  },
  "the disk report uses the system df and du and sees root-only roots": async (c) => {
    const { deps, log } = fakes();
    const r = json(await c.createHandlers(deps).disk({ vm: "vm1" }, EXTRA));
    const script = log.ssh.find((x) => x.includes("@@DOCKER"))!;
    assert.ok(script.startsWith("PATH=/usr/bin:/bin:$PATH\n"), script);
    assert.ok(script.includes('sudo -n test -d "$r"'), script);
    assert.ok(DECL.du_timeout_s <= 30 && script.includes(') > "$t/$i" & done'), "the du runs are parallel and short: an MCP call ends at 60 s");
    assert.equal(r.df[0].mount, "/");
    assert.deepEqual(r.largest_dirs["/var/log"], [{ path: "/var/log/journal", bytes: 300 }]);
  },
  "every call leaves one audit line with caller, target and result": async (c) => {
    const { deps, log } = fakes();
    const h = c.createHandlers(deps);
    await h.images({ vm: "vm1" }, EXTRA);
    await h.disk({ vm: "vm1" }, EXTRA);
    await h.suppressions({ action: "list" }, EXTRA);
    assert.deepEqual(log.audit.map((a) => [a[0], a[2], a[3]]), [["docker.images", "ok", "diego"], ["disk.report", "ok", "diego"], ["mail.oci.suppressions", "ok", "diego"]]);
  },
};

// [label, the check that must go red, text to replace, replacement]
const MUTANTS: [string, string, string, string][] = [
  ["prune defaults to a real run", "prune is a dry run by default and removes nothing", "const dry = a.dry_run !== false, keep", "const dry = a.dry_run === true, keep"],
  ["running images not protected", "a running container's image is never removed, whatever is asked", "if (img.running.length) reason", "if (false) reason"],
  ["stopped declared not protected", "a stopped declared service keeps its image unless asked", "else if (declaredStopped.length && !includeStoppedDeclared)", "else if (false)"],
  ["job images not kept", "declared job and on-demand images survive", "else if (img.tags.some((t) => d.keepImages.has(t)))", "else if (false)"],
  ["cut listing accepted", "a cut listing removes nothing", "|| !s.PS || !s.END)", "|| !s.PS)"],
  ["no scrubbing", "no output carries a secret", 'out = out.split(s).join("***")', "out = out"],
  ["token fields passed through", "gitea list never returns a token value", "const view = (t: any) => ({ id: t.id,", "const view = (t: any) => ({ ...t, id: t.id,"],
  ["gitea delete not dry", "gitea delete is dry by default and deletes only the names given", "return { user, dry_run: true, would_delete", "if (false) return { user, dry_run: true, would_delete"],
  ["gitea deletes every token", "gitea delete is dry by default and deletes only the names given", "const hit = tokens.filter((t) => want.includes(t.name));", "const hit = tokens;"],
  ["suppression remove not dry", "suppression remove is dry by default", "if (dry) return { dry_run: true, would_remove: hit };", ""],
  ["auth plane not refused", "ship.dispatch refuses the auth plane without the flag", "if (held.length) throw", "if (false) throw"],
  ["auth list fails open", "ship.dispatch with an unreadable auth-plane list dispatches nothing", 'if (!Array.isArray(auth)) throw new Error("the auth-plane list is unreadable; nothing was dispatched");', "auth ??= [];"],
  ["dispatch defaults to real", "ship.dispatch is a dry run by default", "const dry = a.dry_run !== false, vm", "const dry = a.dry_run === true, vm"],
  ["drift forgets the declared side", "drift against the fixture", "live.filter((c) => !d.containers.has(c.name))", "live.filter(() => false)"],
  ["reserve of the whole disk", "runner preflight is the Ship's formula", "c.SHIP_OS_RESERVE_GB * 1024;", "0;"],
  ["busybox df and du", "the disk report uses the system df and du and sees root-only roots", "`${SYSTEM_PATH}\nt=$(mktemp", "`t=$(mktemp"],
  ["no audit on success", "every call leaves one audit line with caller, target and result", 'deps.audit(tool, scrub(target, env), "ok", caller);', ""],
];

let n = 0;
const ok = (name: string) => { n++; console.log(`ok - ${name}`); };

const core = await import(CORE_URL.href);
for (const [name, check] of Object.entries(CHECKS)) { await check(core); ok(name); }

const source = readFileSync(CORE_URL, "utf8");
for (const [i, [label, target, from, to]] of MUTANTS.entries()) {
  assert.ok(source.includes(from), `mutant '${label}' is stale: its text is not in the core`);
  const file = at(`./mcp/fleet-maint/.mutant-${process.pid}-${i}.ts`);
  writeFileSync(file, source.replace(from, to));
  try {
    const mutant = await import(file.href);
    await assert.rejects(() => CHECKS[target](mutant), `mutant '${label}' NOT caught`);
    ok(`mutant caught: ${label}`);
  } finally { rmSync(file, { force: true }); }
}

// the declaration: schemas, registration, router names and access
const NAMES = Object.keys(DECL.tools);
assert.equal(NAMES.length, 7);
for (const [name, t] of Object.entries<any>(DECL.tools)) {
  assert.ok(["read", "write"].includes(t.access) && t.description && t.router, name);
  for (const [k, p] of Object.entries<any>(t.params)) assert.ok(["string", "boolean", "array"].includes(p.type) && p.description, `${name}.${k}`);
  if (t.params.dry_run) assert.equal(t.params.dry_run.default, true, `${name}: dry_run must default to true`);
}
assert.equal(DECL.tools["devops.docker.prune"].params.dry_run.default, true);
assert.equal(DECL.tools["devops.docker.prune"].params.keep.default, "running");
assert.equal(DECL.tools["devops.workflows.ship_dispatch"].params.owner_approved_auth_plane.default, false);
ok("every declared tool has a schema; write tools default to dry run");
const wiring = readFileSync(at("./mcp/tools/fleet-maint.ts"), "utf8");
assert.deepEqual([...wiring.matchAll(/server\.tool\("([^"]+)"/g)].map((m) => m[1]).sort(), [...NAMES].sort());
assert.match(readFileSync(at("./mcp/factory.ts"), "utf8"), /registerFleetMaintTools\(s\)/);
ok("every declared tool is registered");
const rulesFile = at("../../../infra-api_cloudy-all-mcp/src/catalogue/catalogue.rules.json");
if (existsSync(rulesFile)) {
  const rules = JSON.parse(readFileSync(rulesFile, "utf8")).rules.filter((r: any) => r.server === "cloudy-c3-mcp" && r.match);
  for (const [name, t] of Object.entries<any>(DECL.tools)) {
    const key = `devops.${name.replace(/^devops\./, "").replaceAll(".", "_")}`;
    const rule = rules.find((r: any) => new RegExp(r.match).test(key));
    const routed = key.match(new RegExp(rule.match))!;
    assert.equal(rule.name.replace(/\$(\d)/g, (_: string, i: string) => routed[+i]), t.router, name);
    assert.equal(rule.access, t.access, name);
  }
  ok("the router names and access levels match the declaration");
}
console.log(`${n} passed`);
