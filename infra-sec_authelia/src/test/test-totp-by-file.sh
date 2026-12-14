#!/bin/sh
# #1884 (5): the TOTP seed reaches the authelia CLI by file, never as an argument, and a failed or
# unverified file import falls back to the argument path so the factor is never lost.
# Runs the real TOTP block of templates/init.sh.tpl against a stub `authelia` that logs its argv.
set -eu
HERE=$(cd "$(dirname "$0")/.." && pwd)
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
SEED=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP
fail=0
ok() { echo "PASS $1"; }
bad() { echo "FAIL $1"; fail=1; }

# the block between the seed-file line and its closing fi, @BASE_DOMAIN@ rendered
sed -n '/^TOTP_SEED_FILE=/,/^fi$/p' "$HERE/templates/init.sh.tpl" | sed 's/@BASE_DOMAIN@/example.com/g' \
  | sed "s#/run/secrets/AUTHELIA_USER_ME_TOTP_SECRET#$W/seed#" > "$W/block.sh"
grep -q 'totp import' "$W/block.sh" || { echo "FAIL block not found"; exit 1; }
printf '%s\n' "$SEED" > "$W/seed"

run() {  # $1 = stub mode: good | wrong | importfail
  mkdir -p "$W/bin"; : > "$W/argv"
  cat > "$W/bin/authelia" <<STUB
#!/bin/sh
printf '%s\n' "\$*" >> "$W/argv"
case "\$*" in
  *"totp import"*) [ "$1" = importfail ] && exit 1; cp "\$5" "$W/imported.yml" 2>/dev/null || true ;;
  *"export uri"*) [ "$1" = wrong ] && s=AAAA || s=\$(sed -n 's/.*secret: //p' "$W/imported.yml" | base64 -d)
                  echo "otpauth://totp/example.com:me%40example.com?algorithm=SHA1&digits=6&issuer=example.com&period=30&secret=\$s" ;;
esac
exit 0
STUB
  chmod +x "$W/bin/authelia"
  PATH="$W/bin:$PATH" sh -c ". '$W/block.sh'" > "$W/out" 2>&1
}

run good
if grep -q "$SEED" "$W/argv"; then bad "good: the seed appeared in an authelia argv"; else ok "good: seed never in argv"; fi
grep -q 'generate' "$W/argv" && bad "good: fell back to generate" || ok "good: no generate call"
grep -q 'by file, verified' "$W/out" && ok "good: verified import logged" || bad "good: no verified line"
grep -q "$SEED" "$W/out" && bad "good: seed in the log" || ok "good: seed not in the log"
[ "$(sed -n 's/.*secret: //p' "$W/imported.yml" | base64 -d)" = "$SEED" ] && ok "good: import file carries base64(seed)" || bad "good: import file secret"

for m in wrong importfail; do
  run $m
  grep -q "generate me@example.com --secret $SEED" "$W/argv" && ok "$m: fallback restores the factor" || bad "$m: no fallback generate"
  grep -q 'not verified' "$W/out" && ok "$m: fallback logged" || bad "$m: no fallback line"
done
ls /dev/shm/totp.* >/dev/null 2>&1 && bad "tmp dir left behind" || ok "tmp dir removed"
exit $fail
