#!/bin/sh
# #1884: the TOTP factor converges to the declared (vault) seed on every start.
# Runs the real TOTP block of templates/init.sh.tpl against a stub `authelia` that keeps one stored seed:
#  - fresh storage (schema must be migrated first), converged storage (idempotent: nothing written), a different
#    stored seed (replaced), a failing import (argv fallback), both paths failing (the stored factor is kept);
#  - the seed reaches the CLI by file, never in an argv outside the fallback; nothing secret in the log;
#  - there is never a `totp delete`; the seed comes from the declared file, not from a constant.
# Then three mutants of the block must be killed: delete-before-import, seed-not-from-vault, non-idempotent.
set -eu
HERE=$(cd "$(dirname "$0")/.." && pwd)
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
SEED=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXPJBSQ
OLD=KRSXG5CTMVRXEZLUKRSXG5CTMVRXEZLU
fail=0
ok() { echo "PASS $1"; }
bad() { echo "FAIL $1"; fail=1; }

sed -n '/^TOTP_SEED_FILE=/,/^fi$/p' "$HERE/templates/init.sh.tpl" | sed 's/@BASE_DOMAIN@/example.com/g' \
  | sed "s#/run/secrets/AUTHELIA_USER_ME_TOTP_SECRET#$W/seed#" > "$W/block.sh"
grep -q 'totp import' "$W/block.sh" || { echo "FAIL block not found"; exit 1; }

# stub modes: ok | importfail (file import fails) | allfail (import and generate fail) | nomigrate (fresh schema: every totp op fails until migrate up)
run() {  # $1 = block file, $2 = mode, $3 = stored seed at start ('' = none), $4 = declared seed
  mkdir -p "$W/bin"; : > "$W/argv"; printf '%s' "$3" > "$W/stored"; rm -f "$W/migrated"; printf '%s\n' "$4" > "$W/seed"
  cat > "$W/bin/authelia" <<STUB
#!/bin/sh
printf '%s\n' "\$*" >> "$W/argv"
mode=$2
case "\$*" in
  *"migrate up"*) : > "$W/migrated"; exit 0 ;;
esac
if [ "\$mode" = nomigrate ] && [ ! -f "$W/migrated" ]; then echo "Error: storage schema outdated" >&2; exit 1; fi
case "\$*" in
  *"totp import"*) [ "\$mode" = importfail ] || [ "\$mode" = allfail ] && exit 1
                   sed -n 's/.*secret: //p' "\$5" | base64 -d > "$W/stored" ;;
  *"totp generate"*) [ "\$mode" = allfail ] && exit 1
                   printf '%s' "\$(printf '%s\n' "\$*" | sed -n 's/.*--secret \([A-Z2-7]*\).*/\1/p')" > "$W/stored" ;;
  *"totp delete"*) : > "$W/stored" ;;
  *"export uri"*) [ -s "$W/stored" ] && echo "otpauth://totp/example.com:me@example.com?algorithm=SHA1&digits=6&issuer=example.com&period=30&secret=\$(cat "$W/stored")" ;;
esac
exit 0
STUB
  chmod +x "$W/bin/authelia"
  PATH="$W/bin:$PATH" sh -c ". '$1'" > "$W/out" 2>&1 || true
}
stored() { cat "$W/stored"; }
writes() { grep -c 'totp import\|totp generate\|totp delete' "$W/argv" || true; }

suite() {  # $1 = block file; prints PASS/FAIL lines, returns 1 on any failure
  f=0; B=$1
  c() { if [ "$1" = ok ]; then ok "$2"; else bad "$2"; f=1; fi; }
  run "$B" nomigrate "" $SEED
  [ "$(stored)" = "$SEED" ] && c ok "fresh storage: converges to the declared seed" || c no "fresh storage: converges to the declared seed"
  [ -f "$W/migrated" ] && c ok "fresh storage: schema migrated first" || c no "fresh storage: schema migrated first"
  grep -q 'totp generate' "$W/argv" && c no "fresh: the argv path was not needed" || c ok "fresh: the argv path was not needed"
  grep -q "$SEED" "$W/argv" && c no "fresh: the seed is in an argv" || c ok "fresh: the seed never in an argv"
  grep -q "$SEED" "$W/out" && c no "fresh: the seed is in the log" || c ok "fresh: the seed not in the log"
  grep -q 'fingerprint' "$W/out" && c ok "fresh: a fingerprint is logged" || c no "fresh: a fingerprint is logged"
  run "$B" ok "$SEED" $SEED
  [ "$(writes)" = 0 ] && c ok "converged: idempotent, nothing written" || c no "converged: idempotent, nothing written"
  grep -q 'already converged' "$W/out" && c ok "converged: said so" || c no "converged: said so"
  run "$B" ok "$OLD" $SEED
  [ "$(stored)" = "$SEED" ] && c ok "different stored seed: replaced by the declared one" || c no "different stored seed: replaced"
  run "$B" ok "$OLD" $OLD
  [ "$(stored)" = "$OLD" ] && c ok "the declared seed is read from the declared file" || c no "declared seed read from the file"
  run "$B" importfail "$OLD" $SEED
  [ "$(stored)" = "$SEED" ] && grep -q 'not verified' "$W/out" && c ok "import fails: the argv fallback converges" || c no "import fails: the argv fallback converges"
  run "$B" allfail "$OLD" $SEED
  [ "$(stored)" = "$OLD" ] && c ok "all paths fail: the stored factor is kept, never destroyed" || c no "all paths fail: the stored factor is kept"
  run "$B" allfail "" $SEED
  grep -q 'could not be converged' "$W/out" && c ok "all paths fail: reported" || c no "all paths fail: reported"
  grep -q 'totp delete' "$W/argv" && c no "a totp delete was issued" || c ok "never a totp delete"
  ls /dev/shm/totp.* >/dev/null 2>&1 && c no "tmp dir left behind" || c ok "tmp dir removed"
  return $f
}

echo "== real block"
suite "$W/block.sh" || fail=1

echo "== mutants (each must be killed by the suite)"
mut() {  # $1 name, $2 sed program applied to the block
  sed "$2" "$W/block.sh" > "$W/mut.sh"
  if cmp -s "$W/block.sh" "$W/mut.sh"; then bad "mutant '$1' did not apply"; return; fi
  # A subshell: a killed mutant makes the suite call bad(), which sets the global fail; that must not leak out.
  if (suite "$W/mut.sh") >/dev/null 2>&1; then bad "mutant '$1' SURVIVED"; else ok "mutant '$1' killed"; fi
}
mut "delete before a failed import" 's#^    authelia storage user totp import#    authelia storage user totp delete me@example.com --config /config/configuration.yml >/dev/null 2>\&1 || true; authelia storage user totp import#'
mut "seed not from the vault file" 's#^  SEED_B32=.*#  SEED_B32=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA#'
mut "non idempotent" 's#^  if totp_has_seed; then$#  if false; then#'
mut "no schema migration" 's#authelia storage migrate up#true#'
mut "seed in an argv for the import" 's#totp import "\$TD/import.yml"#totp import "$TD/import.yml" --secret "$SEED_B32"#'
exit $fail
