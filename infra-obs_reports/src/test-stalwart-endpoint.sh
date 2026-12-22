#!/usr/bin/env bash
# #2201 the Stalwart submission address the reports derive: the Caddy L4 smtps upstream is an ADDRESS (10.0.0.6:3465); the old lookup only knew VM names,
# matched nothing and left oci-mail's 10.0.0.3, so every report ended "FAILED local delivery to Stalwart (smtp://10.0.0.3:3465)".
# The derivation block of entrypoint.sh is cut out and run against a fake fleet declaration; a copy without the address case must give the old, wrong answer.
set -uo pipefail
cd "$(dirname "$0")"
pass=0; fail=0
ck() { if [ "$2" = "$3" ]; then echo "  ok   $1"; pass=$((pass+1)); else echo "  FAIL $1 (want '$3', got '$2')"; fail=$((fail+1)); fi; }
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
cat > "$W/_cloud-data-consolidated.json" <<'J'
{"vms":{"oci-E2-f_0":{"ssh_alias":"oci-mail","wg_ip":"10.0.0.3"},"oci-A1-f_0":{"ssh_alias":"oci-apps","wg_ip":"10.0.0.6"}}}
J
echo '{"l4_routes":[{"sni":"smtps.example.org","upstream":"10.0.0.6:3465"}]}' > "$W/build-caddy.json"
echo '{"services":{"maddy":{"ports":{"smtp":465}}}}' > "$W/build-maddy.json"
echo '{"services":{"stalwart":{"extra_ports":{"2465":{"service":"smtp_ssl"},"3465":{"service":"smtp_ssl_proxy"},"2025":{"service":"smtp_shadow"}}}}}' > "$W/build-stalwart.json"
block() { awk 'prev ~ /^if \[ -n "\$CONSOLIDATED" \] && command -v jq/ && /DIST_DIR=/ {p=1; print prev} p==1 {print} p==1 && /^fi$/ {exit} {prev=$0}' "$1" > "$2"; }
run() { CONSOLIDATED="$W/_cloud-data-consolidated.json" bash -c "set -u; . '$1'; echo FALLBACK=\${MAIL_SUBMIT_FALLBACK:-}" 2>/dev/null | sed -n 's/^FALLBACK=//p'; }
block entrypoint.sh "$W/real.sh"
ck "the derivation block was found" "$([ "$(wc -l < "$W/real.sh")" -gt 20 ] && echo yes || echo no)" yes
ck "an address upstream gives Stalwart's own address (oci-apps 10.0.0.6)" "$(run "$W/real.sh")" "smtps://10.0.0.6:2465"
python3 - "$W/real.sh" "$W/mut.sh" <<'P'
import re, sys
s = open(sys.argv[1]).read()
s = re.sub(r"    case \"\$STALWART_VM\" in\n      \[0-9\]\*.*?\n    esac\n", "", s, flags=re.S)
open(sys.argv[2], "w").write(s)
P
ck "mutation: without the address case the old wrong answer (oci-mail 10.0.0.3) comes back" "$(run "$W/mut.sh")" "smtps://10.0.0.3:2465"
echo '{"l4_routes":[{"sni":"smtps.example.org","upstream":"oci-apps:3465"}]}' > "$W/build-caddy.json"
ck "the PROXY-protocol port 3465 is never used for a direct client (declared smtp_ssl port 2465 wins)" "$(run "$W/real.sh" | sed "s/.*://")" 2465
ck "a VM-name upstream still resolves through the consolidated VM table" "$(run "$W/real.sh")" "smtps://10.0.0.6:2465"
echo "stalwart-endpoint: $pass passed, $fail failed"; [ "$fail" -eq 0 ]
