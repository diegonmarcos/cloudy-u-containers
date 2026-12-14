// #2105 tester: the fleet's Matomo API token belongs to the view-only user c3-readonly, so /matomo/sites must use a
// method a view user may call. SitesManager.getAllSites needs superuser access and answers 401 for that token.
// Plain node, no install, no network. The Go port (cloudy-all-go-api) is checked too: the parity harness compares them.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const node = readFileSync(join(here, "code", "api", "routes", "matomo.ts"), "utf8");
const go = readFileSync(join(here, "..", "..", "infra-api_cloudy-all-go-api", "src", "code", "allapi", "routes.go"), "utf8");
let fail = 0;
const check = (n, c) => { console.log(`${c ? "PASS" : "FAIL"} ${n}`); if (!c) fail++; };
check("M1 /matomo/sites uses getSitesWithAtLeastViewAccess (Node)", /matomoApiCall\("SitesManager\.getSitesWithAtLeastViewAccess"\)/.test(node));
check("M2 no superuser-only SitesManager.getAllSites call (Node; view user -> 401)", !/SitesManager\.getAllSites/.test(node));
check("M3 the Go port routes /matomo/sites to the same method (parity)", /"\/matomo\/sites", "[^"]*", "SitesManager\.getSitesWithAtLeastViewAccess"/.test(go) && !/SitesManager\.getAllSites/.test(go));
console.log(fail ? `${fail} failed` : "all passed");
process.exit(fail ? 1 : 0);
