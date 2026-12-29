#!/usr/bin/env bash
# Mutation test for render-dist-secret-mounts-guard.sh: a render that strips secret mounts must go
# red; a render that keeps them, or adds some, must stay green.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"; GUARD="$HERE/render-dist-secret-mounts-guard.sh"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
P=0; F=0
ok() { P=$((P+1)); echo "  ok   $1"; }; bad() { F=$((F+1)); echo "  FAIL $1"; }
new_repo() { rm -rf "$T/r"; mkdir -p "$T/r/svc/dist/compose"; git -C "$T/r" init -q
  printf '{"volumes":["./.secrets.d:/run/secrets:ro","./.secrets.json:/run/secrets.json:ro"],"env_file":[".secrets"]}' > "$T/r/svc/dist/compose/docker-compose.yml"
  git -C "$T/r" add -A; git -C "$T/r" -c user.email=t@t -c user.name=t commit -q -m base; }
run() { bash "$GUARD" "$T/r" svc >"$T/out" 2>&1; }

new_repo; echo x > "$T/r/svc/dist/.src-hash"; run && ok "src-hash only change: green" || { bad "false positive"; cat "$T/out"; }
new_repo; printf '{"volumes":[],"env_file":[]}' > "$T/r/svc/dist/compose/docker-compose.yml"
run && bad "MUTATION stripped mounts not caught" || { grep -q 'svc/dist/compose/docker-compose.yml' "$T/out" && ok "mutation: stripped secret mounts turn the guard red" || bad "red but path not named"; }
new_repo; rm "$T/r/svc/dist/compose/docker-compose.yml"
run && bad "MUTATION deleted compose not caught" || ok "mutation: deleted compose turns the guard red"
new_repo; printf '{"volumes":["./.secrets.d:/run/secrets:ro","./.secrets.json:/run/secrets.json:ro","/run/secrets/x"],"env_file":[".secrets"]}' > "$T/r/svc/dist/compose/docker-compose.yml"
run && ok "added mounts: green" || bad "added mounts rejected"
# a retired service (gone from build.json and from the render) takes its mounts with it; any other drop stays red
svc_json() { printf '"%s":{"container_name":"c-%s","volumes":["./.secrets.d:/run/secrets:ro"]}' "$1" "$1"; }
two_repo() { new_repo; printf '{"services":{%s,%s}}' "$(svc_json a)" "$(svc_json b)" > "$T/r/svc/dist/compose/docker-compose.yml"
  printf '{"containers":{"a":{"container_name":"c-a"},"b":{"container_name":"c-b"}}}' > "$T/r/svc/build.json"
  git -C "$T/r" add -A; git -C "$T/r" -c user.email=t@t -c user.name=t commit -q -m two; }
only_a() { printf '{"services":{%s}}' "$(svc_json a)" > "$T/r/svc/dist/compose/docker-compose.yml"; }
retire_b() { printf '{"containers":{"a":{"container_name":"c-a"}}}' > "$T/r/svc/build.json"; }
two_repo; retire_b; only_a; run && ok "retired service: green" || { bad "retired service rejected"; cat "$T/out"; }
two_repo; only_a; run && bad "MUTATION dropped, still declared service not caught" || ok "mutation: a declared service missing from the render is red"
two_repo; retire_b; printf '{"services":{"a":{"container_name":"c-a","volumes":[]}}}' > "$T/r/svc/dist/compose/docker-compose.yml"
run && bad "MUTATION strip beside a retirement not caught" || ok "mutation: a stripped mount beside a retirement is red"
echo "render-dist-secret-mounts-guard.test: $P passed, $F failed"; [ "$F" -eq 0 ]
