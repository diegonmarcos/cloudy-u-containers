// Tester (#2098): am.mjs and memory.schema.json here, and _shared/memory.schema.json, are BYTE COPIES of
// _git-repos-master 0_claude-sot/agents-memory (the one declaration and the one implementation). Compared against a
// local SoT checkout (AM_SOT_DIR) or the public raw files on main. Unreachable SoT is a FAILURE, never a skip.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const CODE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = path.join(CODE, '..', '..', '..');
const RAW = process.env.AM_SOT_RAW || 'https://raw.githubusercontent.com/diegonmarcos/_git-repos-master/main/0_claude-sot/agents-memory';
async function sot(f) {
  if (process.env.AM_SOT_DIR) return fs.readFileSync(path.join(process.env.AM_SOT_DIR, f), 'utf8');
  return execFileSync('python3', [path.join(ROOT, '_shared', 'lint', 'cloud_ci_fetch.py'), `${RAW}/${f}`], { encoding: 'utf8' });
}
let fail = 0;
for (const [f, copies] of [['am.mjs', [path.join(CODE, 'am.mjs')]], ['memory.schema.json', [path.join(CODE, 'memory.schema.json'), path.join(ROOT, '_shared', 'memory.schema.json')]]]) {
  let s;
  try { s = await sot(f); } catch (e) { console.error(`FAIL SoT ${f} unreachable: ${e.message}`); fail++; continue; }
  for (const c of copies) {
    const ok = fs.existsSync(c) && fs.readFileSync(c, 'utf8') === s;
    if (!ok) { console.error(`FAIL ${path.relative(ROOT, c)} is not a byte copy of 0_claude-sot/agents-memory/${f} (copy it from the SoT, never edit it here)`); fail++; }
    else console.log(`PASS ${path.relative(ROOT, c)} == SoT ${f}`);
  }
}
process.exit(fail ? 1 : 0);
