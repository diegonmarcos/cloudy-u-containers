// Run: node --test mcp/redact.test.ts   (Node >= 22.18, no dependencies). Fake secrets are assembled so no scanner sees one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as real from "./redact.ts";
import { Router, type Backend, type ServerEntry } from "./router.ts";

const V = "hunter2" + "value";
const BODY = "abcdefghij0123456789ABCDEFGH";
const LEAKS: Array<[string, string]> = [
  [`NOREPLY_PASSWORD=${V}`, V],
  [`export MM_CLAUDE_PASSWORD=${V} and more`, V],
  [`SMTP_PASS=two words ${V}`, V],
  [`api_token=${V}`, V],
  [`docker run -e CLIENT_SECRET=${V} img`, V],
  [`"Env": ["MM_CLAUDE_PASSWORD=${V}", "TZ=UTC"]`, V],
  [`      SESSION_KEY: ${V}`, V],
  [`DB_CREDENTIAL="${V}"`, V],
  [`PRIVATE_SEED=${V}`, V],
  ["ghp_" + BODY, BODY],
  ["github_pat_" + BODY, BODY],
  ["Authorization: Bearer sk-" + BODY, BODY],
  ["id AKIA" + "ABCDEFGHIJKLMNOP", "ABCDEFGHIJKLMNOP"],
  ["-----BEGIN OPENSSH " + `PRIVATE KEY-----\n${BODY}\n-----END OPENSSH PRIVATE KEY-----`, BODY],
  ["-----BEGIN RSA " + `PRIVATE KEY-----\n${BODY}`, BODY],
];
const KEPT = [
  "PATH=/usr/bin:/bin", "container mm Up 3 days", "task-force-is-a-long-hyphenated-name-here", "Key: see the table above",
  "PASSWORD=${MM_PASSWORD}", "docker exec d env | cut -d= -f1", "NOREPLY_PASSWORD", "monkeys ate 3 bananas",
];

function check(m: typeof real): void {
  for (const [line, secret] of LEAKS) {
    assert.ok(!m.redactText(line).includes(secret), `leaked: ${line}`);
    const ssh = { content: [{ type: "text", text: JSON.stringify({ stdout: `TZ=UTC\n${line}\n`, stderr: "", code: 0 }) }] };
    assert.ok(!JSON.stringify(m.redactResult(ssh)).includes(secret), `leaked through ssh_exec JSON: ${line}`);
  }
  assert.ok(!JSON.stringify(m.redactResult({ environment: { MM_PASSWORD: V } })).includes(V), "leaked an env object");
  for (const line of KEPT) assert.equal(m.redactText(line), line);
  assert.ok(m.mayCarrySecrets("cloudy-c3-mcp", "infra_devops", { method: "ssh_exec" }));
  assert.ok(m.mayCarrySecrets("cloudy-c3-mcp", "infra_github", { method: "run_view" }));
  assert.ok(m.mayCarrySecrets("services", "container_logs", {}));
  assert.ok(!m.mayCarrySecrets("google-workspace-mcp", "gmail_search", {}));
}

test("secret values are redacted, everything else is kept", () => check(real));

test("the router redacts what an exec tool returns and leaves other tools alone", async () => {
  const backend: Backend = {
    async listTools() { return [{ name: "infra_devops" }, { name: "mail" }]; },
    async callTool() { return { content: [{ type: "text", text: `NOREPLY_PASSWORD=${V}` }] }; },
  };
  const entries: ServerEntry[] = [
    { name: "cloudy-c3-mcp", description: "c3", urls: [] },
    { name: "cloudy-apps-communication-mcp", description: "comm", urls: [] },
  ];
  const r = new Router(entries, backend);
  assert.ok(!JSON.stringify(await r.call("cloudy-c3-mcp", "infra_devops", { method: "ssh_exec" })).includes(V));
  assert.ok(JSON.stringify(await r.call("cloudy-apps-communication-mcp", "mail", {})).includes(V));
});

test("planted mutants go red", async () => {
  const src = readFileSync(new URL("./redact.ts", import.meta.url), "utf8");
  const mutants: Array<[string, string]> = [
    ['"PASSWORD|PASS|TOKEN|SECRET|KEY|CREDENTIAL|PRIVATE"', '"PASSWORD|TOKEN|SECRET|KEY|CREDENTIAL|PRIVATE"'],
    ['"PASSWORD|PASS|TOKEN|SECRET|KEY|CREDENTIAL|PRIVATE"', '"PASSWORD|PASS|TOKEN|SECRET|KEY"'],
    [".replace(LINE, `$1${MARK}`)", ""],
    [".replace(INLINE, `$1${MARK}`)", ""],
    [".replace(YAML, `$1${MARK}`)", ""],
    ["for (const s of SHAPES) out = out.replace(s, MARK);", ""],
    ["|$)/g,", ")/g,"],
    ["const parsed = JSON.parse(t);", "throw 0; const parsed = t;"],
    ["ENV_NAME.test(k) && ", "false && "],
    ['server === "cloudy-c3-mcp" || ', ""],
  ];
  const dir = mkdtempSync(join(tmpdir(), "redact-"));
  try {
    for (const [n, [from, to]] of mutants.entries()) {
      assert.ok(src.includes(from), `mutant ${n} no longer applies`);
      const file = join(dir, `m${n}.ts`);
      writeFileSync(file, src.replace(from, () => to));
      const m = (await import(pathToFileURL(file).href)) as typeof real;
      assert.throws(() => check(m), `mutant ${n} survived`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
