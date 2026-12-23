#!/usr/bin/env node
// mail-switch-drift.ts — reports every cloud-mail-intel-api runtime switch that differs from its declaration.
//   node mail-switch-drift.ts <path to user-comm_cloud-mail-intel-api/build.json>   (needs a mesh route)
// Exit 0 = the running switches equal build.json; 1 = a difference; 2 = could not be checked (never a pass).
import { readFileSync } from "node:fs";
import { MAIL_INTEL_URL, POLICY, readSwitches } from "./mail-switches.ts";

/** One line per module whose running value differs from the declared one (undeclared = OFF, as the service does). */
export function drift(declared: Record<string, boolean>, running: Record<string, boolean>, modules = POLICY.modules): string[] {
  return [...new Set([...modules, ...Object.keys(declared), ...Object.keys(running)])]
    .filter((m) => (declared[m] ?? false) !== (running[m] ?? false))
    .map((m) => `${m}: running ${running[m] ? "ON" : "OFF"}, declared ${declared[m] ? "ON" : "OFF"}`);
}

export function declaredSwitches(buildJsonText: string): Record<string, boolean> {
  const s = JSON.parse(buildJsonText)?.runtime?.mail_intel?.switches;
  if (!s || typeof s !== "object" || !Object.keys(s).length) throw new Error("build.json declares no runtime.mail_intel.switches");
  return s;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const declared = declaredSwitches(readFileSync(process.argv[2], "utf8"));
    const running = await readSwitches(fetch, process.env.MAIL_INTEL_URL || MAIL_INTEL_URL);
    console.log(`declared ${JSON.stringify(declared)}\nrunning  ${JSON.stringify(running)}`);
    const d = drift(declared, running);
    for (const line of d) console.log(`::error::mail-intel switch drift: ${line} (mirror the runtime change into build.json runtime.mail_intel.switches)`);
    if (!d.length) console.log("no drift: the running switches equal the declaration");
    process.exit(d.length ? 1 : 0);
  } catch (e) {
    console.log(`::error::mail-intel switch drift could not be checked: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(2);
  }
}
