// #2070 guard: an owned mesh name must never inherit the zone wildcard AAAA (the hub).
// Hickory answers AAAA for an A-only owned name from the wildcard, so a v6-first client
// dials the hub where nothing listens. Rule: in every rendered zone, each owned name
// (A row, not the hub) has its own AAAA that is not the wildcard AAAA. Checked on the
// declarative source (build.json: every A-only row must be coverable) and on the
// rendered dist zones. Mutation self-tests prove the checker bites.
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = join(root, 'infra-net_hickory-dns');

export function parseZone(text) {
  const rows = [];
  for (const l of text.split('\n')) {
    const m = l.match(/^(\S+)\s+IN\s+(A|AAAA)\s+(\S+)\s*$/);
    if (m) rows.push({ name: m[1], type: m[2], value: m[3] });
  }
  return rows;
}

// returns list of error strings
export function check(rows, hubV4, hubV6) {
  const errs = [];
  const wild = rows.find(r => r.name === '*' && r.type === 'AAAA');
  if (!wild || wild.value !== hubV6) errs.push(`wildcard AAAA is not the hub ${hubV6}`);
  const owned = new Map();
  for (const r of rows) if (r.name !== '*' && r.name !== '@') {
    if (!owned.has(r.name)) owned.set(r.name, { A: [], AAAA: [] });
    owned.get(r.name)[r.type].push(r.value);
  }
  for (const [n, v] of owned) {
    if (v.A.length && v.A.some(a => a !== hubV4) && !v.AAAA.length)
      errs.push(`${n}: owned A ${v.A} has no AAAA, inherits wildcard ${hubV6}`);
    for (const a of v.AAAA) {
      if (v.A.length && !v.A.includes(hubV4) && a === hubV6)
        errs.push(`${n}: AAAA is the hub ${hubV6} but A is ${v.A}`);
      if (v.A.length && !v.A.includes(hubV4)) {
        const exp = v.A.map(x => 'fd0c:1d00::' + x.split('.')[3]);
        if (!exp.includes(a)) errs.push(`${n}: AAAA ${a} is not the ULA of A ${v.A}`);
      }
    }
  }
  return errs;
}

const bj = JSON.parse(readFileSync(join(dir, 'build.json'), 'utf8'));
// #2124: the hub = the Caddy host (oci-apps since gcp-proxy was lost); its v4 is derived from the declared
// v6 (fd0c:1d00::N <-> 10.0.0.N), never a literal, so a Caddy move keeps this guard honest.
const hubV6 = bj.dns.caddy_wg_ipv6, hubV4 = '10.0.0.' + parseInt(hubV6.split('::')[1], 10);
let bad = 0;
const fail = m => { console.log('FAIL: ' + m); bad = 1; };

// source: every non-hub A row must be a 10.0.0.N address so the generator can derive its AAAA
for (const [z, recs] of Object.entries(bj.dns.records || {}))
  for (const r of recs) if (r.type === 'A' && r.value !== hubV4 && !/^10\.0\.0\.\d+$/.test(r.value))
    fail(`source ${z}/${r.name}: A ${r.value} has no derivable ULA`);

// rendered dist
let checked = 0;
for (const z of bj.dns.zones.filter(z => z.includes('.'))) {
  const f = join(dir, 'dist/configs/zones', z + '.zone');
  if (!existsSync(f)) { fail(`${f} missing`); continue; }
  const rows = parseZone(readFileSync(f, 'utf8'));
  checked++;
  for (const e of check(rows, hubV4, hubV6)) fail(`${z}: ${e}`);
}

// mutations on a synthetic zone
const good = parseZone(`@ IN A 10.0.0.1
@ IN AAAA fd0c:1d00::1
redis  IN A  10.0.0.6
redis  IN AAAA  fd0c:1d00::6
embeddings-api  IN A  10.0.0.1
* IN A 10.0.0.1
* IN AAAA fd0c:1d00::1
`);
const muts = {
  'drop owned AAAA': g => g.filter(r => !(r.name === 'redis' && r.type === 'AAAA')),
  'owned AAAA is the hub': g => g.map(r => r.name === 'redis' && r.type === 'AAAA' ? { ...r, value: 'fd0c:1d00::1' } : r),
  'AAAA of the wrong VM': g => g.map(r => r.name === 'redis' && r.type === 'AAAA' ? { ...r, value: 'fd0c:1d00::3' } : r),
  'wildcard AAAA removed': g => g.filter(r => !(r.name === '*' && r.type === 'AAAA')),
};
// the synthetic zone carries its own hub (10.0.0.1 / fd0c:1d00::1), independent of where Caddy lives today
const fxV4 = '10.0.0.1', fxV6 = 'fd0c:1d00::1';
if (check(good, fxV4, fxV6).length) fail('mutation baseline is not clean');
for (const [n, m] of Object.entries(muts)) if (!check(m(good), fxV4, fxV6).length) fail(`mutation not caught: ${n}`);

if (bad) process.exit(1);
console.log(`hickory owned-AAAA guard: ok (${checked} zones, ${Object.keys(muts).length} mutations)`);
