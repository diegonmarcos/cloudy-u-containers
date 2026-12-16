#!/bin/sh
# #1884: run the REAL authelia CLI (image pinned in build.json) on a throwaway sqlite storage with DUMMY seeds.
# Prints the CLI error text of each path (dummy seeds only), then runs the real TOTP block of init.sh.tpl.
# Needs docker. Exit 1 when the init block leaves the user without exactly one TOTP configuration.
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
IMG=$(sed -n 's/.*"image": "\(authelia\/authelia:[^"]*\)".*/\1/p' "$HERE/../build.json" | head -1)
echo "image: $IMG"
W=$(mktemp -d); chmod 777 "$W"; trap 'rm -rf "$W"' EXIT
cat > "$W/configuration.yml" <<CFG
server: {address: 'tcp://:9091'}
log: {level: info}
storage: {local: {path: /w/db.sqlite3}, encryption_key: 'dummy-encryption-key-for-a-throwaway-test-0123456789'}
authentication_backend: {file: {path: /w/users.yml}}
session: {secret: x, cookies: [{domain: example.com, authelia_url: 'https://auth.example.com'}]}
access_control: {default_policy: deny}
notifier: {filesystem: {filename: /w/n.txt}}
identity_validation: {reset_password: {jwt_secret: dummy}}
CFG
echo 'users: {}' > "$W/users.yml"
A() { docker run --rm -v "$W:/w" "$IMG" authelia "$@" --config /w/configuration.yml; }
S32=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP
S52=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXPJBSW
b64() { printf %s "$1" | base64 | tr -d '\n'; }
count() { A storage user totp export uri 2>&1 | grep -c '^otpauth://' ; }
A storage migrate up 2>&1 | grep -v "^ *--" | head -5
A storage schema-info 2>&1 | tail -3
for S in $S32 $S52; do
  echo "== seed length ${#S}"
  printf 'totp_configurations:\n  - created_at: 2026-12-16T00:00:00Z\n    username: me@example.com\n    issuer: example.com\n    algorithm: SHA1\n    digits: 6\n    period: 30\n    secret: %s\n' "$(b64 $S)" > "$W/import.yml"
  echo "-- import:";   A storage user totp import /w/import.yml 2>&1 | grep -v '^ *--\|^$\|^Usage\|^Flags\|^Global' | head -6; echo "count=$(count)"
  A storage user totp delete me@example.com >/dev/null 2>&1
  echo "-- generate --secret:"; A storage user totp generate me@example.com --secret "$S" --algorithm SHA1 --digits 6 --period 30 --force 2>&1 | sed "s/$S/DUMMYSEED/" | grep -v '^ *--\|^$\|^Usage\|^Flags\|^Global' | head -6; echo "count=$(count)"
  A storage user totp delete me@example.com >/dev/null 2>&1
done
echo "== done"
echo "== overwrite semantics (dummy seeds A then B, same user)"
A2=KRSXG5CTMVRXEZLUKRSXG5CTMVRXEZLU
printf 'totp_configurations:\n  - created_at: 2026-12-16T00:00:00Z\n    username: me@example.com\n    issuer: example.com\n    algorithm: SHA1\n    digits: 6\n    period: 30\n    secret: %s\n' "$(b64 $S32)" > "$W/a.yml"
printf 'totp_configurations:\n  - created_at: 2026-12-16T00:00:00Z\n    username: me@example.com\n    issuer: example.com\n    algorithm: SHA1\n    digits: 6\n    period: 30\n    secret: %s\n' "$(b64 $A2)" > "$W/b.yml"
A storage user totp import /w/a.yml 2>&1 | grep -v '^ *--\|^$' | head -2
echo "-- import B over A:"; A storage user totp import /w/b.yml 2>&1 | grep -v '^ *--\|^$\|^Usage\|^Flags\|^Global' | head -3
echo "count=$(count)"; A storage user totp export uri 2>&1 | grep -o 'secret=[A-Z2-7]*' | sed "s/$S32/A/;s/$A2/B/"
echo "-- generate --force over existing:"; A storage user totp generate me@example.com --secret "$A2" --force 2>&1 | grep -v '^ *--\|^$' | head -2 | sed "s/$A2/B/"
A storage user totp export uri 2>&1 | grep -o 'secret=[A-Z2-7]*' | sed "s/$S32/A/;s/$A2/B/"
echo "== done2"
