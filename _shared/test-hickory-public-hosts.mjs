// #1979 guard: a public page never depends on the hub. The declared public pages are forward zones (public DNS),
// the apex answers a non-mesh address, and no owned row of the zone shadows them. Mutation self-tests prove it bites.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'infra-net_hickory-dns');
const APEX = 'diegonmarcos.com';
const PAGES = ['linktree', 'www', 'nexus', 'suite', 'maps'].map(n => `${n}.${APEX}`);

export function check(dns, flake) {
  const errs = [];
  for (const h of PAGES) if (!(dns.public_hosts ?? []).includes(h)) errs.push(`${h} is not a public host (the hub wildcard answers it)`);
  const a = dns.public_apex?.a ?? '';
  if (dns.public_apex?.zone !== APEX || !/^(\d{1,3}\.){3}\d{1,3}$/.test(a) || /^(10|127|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(a))
    errs.push(`apex ${APEX} has no public address`);
  for (const r of dns.records?.[APEX] ?? []) if ((dns.public_hosts ?? []).includes(`${r.name}.${APEX}`)) errs.push(`${r.name}: owned row for a public host`);
  if (!/concatMapStringsSep[^\n]*host: ''[\s\S]*?zone_type = "External"[\s\S]*?buildJson\.dns\.public_hosts/.test(flake)) errs.push('flake emits no forward zone per public host');
  if (!/^\s*\$\{publicBlocks\}$/m.test(flake)) errs.push('named.toml does not include the public forward zones');
  if (!/if suffix == publicApex\.zone then "@ +IN A +\$\{publicApex\.a\}/.test(flake)) errs.push('the apex row ignores public_apex');
  return errs;
}

const dns = JSON.parse(readFileSync(join(dir, 'build.json'), 'utf8')).dns;
const flake = readFileSync(join(dir, 'src/flake.nix'), 'utf8');
let bad = 0;
const fail = m => { console.log('FAIL: ' + m); bad = 1; };
check(dns, flake).forEach(fail);
const muts = {
  'linktree dropped': [{ ...dns, public_hosts: dns.public_hosts?.filter(h => !h.startsWith('linktree')) }, flake],
  'apex on the hub': [{ ...dns, public_apex: { zone: APEX, a: '10.0.0.6' } }, flake],
  'blocks not emitted': [dns, flake.replace(/^\s*\$\{publicBlocks\}$/m, '')],
  'apex row ignored': [dns, flake.replace('${publicApex.a}', '${caddy_wg_ip}')],
};
for (const [n, [d, f]] of Object.entries(muts)) if (!check(d, f).length) fail(`mutation not caught: ${n}`);
if (bad) process.exit(1);
console.log(`hickory public-hosts guard: ok (${PAGES.length} pages + apex, ${Object.keys(muts).length} mutations)`);
