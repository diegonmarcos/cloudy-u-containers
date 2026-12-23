// redact.ts — secret values never leave the router in exec and log output (they would end up in agent transcripts).
// Redacted: the value of KEY=value (and UPPER_CASE: value) whose key names a secret, known token shapes and PEM blocks.
// No dependencies: the file runs under Node's type stripping (tests).

const MARK = "[REDACTED]";
const NAMES = "PASSWORD|PASS|TOKEN|SECRET|KEY|CREDENTIAL|PRIVATE";

// a whole `KEY=value` line: the value may hold spaces (passphrases), so it goes to the end of the line
const LINE = new RegExp(`^([ \\t]*(?:export[ \\t]+)?[A-Za-z0-9_.-]*(?:${NAMES})[A-Za-z0-9_.-]*=)(?!\\$)(?!\\[REDACTED\\])(.+)$`, "gim");
// the same inside a longer line (`-e KEY=value`, a quoted entry of an Env list): the value ends at a blank or a quote
const INLINE = new RegExp(`([A-Za-z0-9_]*(?:${NAMES})[A-Za-z0-9_]*=)(?!\\$)(?!\\[REDACTED\\])("[^"\\n]*"|'[^'\\n]*'|[^\\s"',;&|]+)`, "gi");
// `KEY: value` (compose/yaml), UPPER_CASE keys only: prose such as "Key: see above" stays
const YAML = new RegExp(`^([ \\t-]*[A-Z0-9_]*(?:${NAMES})[A-Z0-9_]*:[ \\t]+)(?!\\$)(?!\\[REDACTED\\])(.+)$`, "gm");
const ENV_NAME = new RegExp(`^[A-Z0-9_]*(?:${NAMES})[A-Z0-9_]*$`);
const SHAPES: RegExp[] = [
  /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
];

export function redactText(text: string): string {
  let out = text;
  for (const s of SHAPES) out = out.replace(s, MARK);
  return out.replace(LINE, `$1${MARK}`).replace(INLINE, `$1${MARK}`).replace(YAML, `$1${MARK}`);
}

/** Every string of a tool result, including JSON carried as text (ssh_exec returns {stdout, stderr} that way). */
export function redactResult(value: unknown): unknown {
  if (typeof value === "string") {
    const t = value.trim();
    if (t.startsWith("{") || t.startsWith("[")) {
      try {
        const parsed = JSON.parse(t);
        const clean = redactResult(parsed);
        return JSON.stringify(clean) === JSON.stringify(parsed) ? value : JSON.stringify(clean, null, 2);
      } catch { /* not JSON: plain text below */ }
    }
    return redactText(value);
  }
  if (Array.isArray(value)) return value.map(redactResult);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) =>
      [k, typeof v === "string" && v && ENV_NAME.test(k) && !v.startsWith("$") ? MARK : redactResult(v)]));
  }
  return value;
}

/** The exec and log tools: the whole control plane (VMs, Docker, CI, cloud CLIs) and anything named like one. */
export function mayCarrySecrets(server: string, tool: string, args: Record<string, unknown>): boolean {
  return server === "cloudy-c3-mcp" || /exec|ssh|shell|logs?\b|_logs?|inspect|compose|docker|terminal|env\b/i.test(`${tool} ${String(args.method ?? "")}`);
}
