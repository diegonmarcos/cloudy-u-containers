#!/bin/bash
# #2027: reproduce the tracer emission rule on a THROWAWAY Stalwart (image pinned in build.json), recovery-mode
# bootstrap with a made-up admin password (no fleet secret). Experiments E1..E4 configure the Stdout tracers through
# the same JMAP objects activate.sh uses, restart, make one failed IMAPS login, and print which log lines appeared.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
IMG=$(python3 -c "import json;print(json.load(open('$HERE/../build.json'))['containers']['app']['image'])" 2>/dev/null || echo stalwartlabs/stalwart:v0.16.5)
echo "image: $IMG"
W=$(mktemp -d); chmod 777 "$W"; mkdir -p "$W/etc" "$W/data"; chmod 777 "$W/etc" "$W/data"
PW=throwaway-pw-$$
USR=admin
REC=1
start() {
  docker rm -f sw >/dev/null 2>&1
  docker run -d --name sw $( [ "$REC" = 1 ] && echo "-e STALWART_RECOVERY_MODE=1 -e STALWART_RECOVERY_ADMIN=admin:$PW" ) \
    -v "$W/etc:/etc/stalwart" -v "$W/data:/var/lib/stalwart" -p 18080:8080 -p 10993:993 "$IMG" >/dev/null
  for i in $(seq 1 40); do curl -s -o /dev/null -m 2 -u "$USR:$PW" http://127.0.0.1:18080/jmap/session && return 0; sleep 2; done
  echo "stalwart did not come up"; docker logs sw 2>&1 | tail -15; exit 1
}
jm() { curl -s -m 20 -u "$USR:$PW" -H 'Content-Type: application/json' -d "$1" http://127.0.0.1:18080/jmap/; }
ACCT() { curl -s -m 10 -u "$USR:$PW" http://127.0.0.1:18080/jmap/session | python3 -c "import json,sys;print(json.load(sys.stdin)['primaryAccounts']['urn:stalwart:jmap'])"; }
setup() {  # $1 = JSON list of tracer objects to create (all existing ones destroyed)
  A=$(ACCT)
  RAW=$(jm "{\"using\":[\"urn:ietf:params:jmap:core\",\"urn:stalwart:jmap\"],\"methodCalls\":[[\"x:Tracer/get\",{\"accountId\":\"$A\",\"ids\":null},\"0\"]]}"); echo "raw get: $(echo "$RAW" | cut -c1-300)"
  IDS=$(jm "{\"using\":[\"urn:ietf:params:jmap:core\",\"urn:stalwart:jmap\"],\"methodCalls\":[[\"x:Tracer/get\",{\"accountId\":\"$A\",\"ids\":null},\"0\"]]}" | python3 -c "import json,sys;print(json.dumps([o['id'] for o in json.load(sys.stdin)['methodResponses'][0][1]['list']]))")
  CR=$(python3 -c "import json,sys;print(json.dumps({'t%d'%i:o for i,o in enumerate(json.loads(sys.argv[1]))}))" "$1")
  jm "{\"using\":[\"urn:ietf:params:jmap:core\",\"urn:stalwart:jmap\"],\"methodCalls\":[[\"x:Tracer/set\",{\"accountId\":\"$A\",\"destroy\":$IDS,\"create\":$CR},\"0\"]]}" | cut -c1-220
}
probe() {
  docker restart sw >/dev/null; sleep 12
  (sleep 2; printf 'a1 LOGIN nobody@invalid.example wrongpw\r\n'; sleep 2; printf 'a2 LOGOUT\r\n'; sleep 1) | timeout 15 openssl s_client -quiet -connect 127.0.0.1:10993 >/dev/null 2>&1
  curl -s -m 5 -o /dev/null -u "admin:bad" http://127.0.0.1:18080/jmap/session
  sleep 3
  L=$(docker logs sw 2>&1)
  echo "total lines: $(echo "$L" | wc -l); DEBUG lines: $(echo "$L" | grep -c ' DEBUG ')"
  echo "$L" | grep -iE 'imap|auth|connection' | cut -c1-230 | tail -8
}
start
A0=$(ACCT)
BS='{"serverHostname":"localhost","defaultDomain":"example.test","requestTlsCertificate":false,"generateDkimKeys":false,"tracer":{"@type":"Stdout","level":"info","ansi":false,"multiline":false,"enable":true,"lossy":false,"events":{},"eventsPolicy":"exclude"}}'
BSOUT=$(jm "{\"using\":[\"urn:ietf:params:jmap:core\",\"urn:stalwart:jmap\"],\"methodCalls\":[[\"x:Bootstrap/set\",{\"accountId\":\"$A0\",\"update\":{\"singleton\":$BS}},\"0\"]]}")
echo "Bootstrap set ok: $(echo "$BSOUT" | grep -c updated)"
SECRET=$(echo "$BSOUT" | python3 -c "import json,sys;print(json.load(sys.stdin)['methodResponses'][0][1]['updated']['singleton']['secret'])")
USR=admin@example.test; PW=$SECRET; REC=0
start
echo "after restart (normal mode) tracer get: $(jm "{\"using\":[\"urn:ietf:params:jmap:core\",\"urn:stalwart:jmap\"],\"methodCalls\":[[\"x:Tracer/get\",{\"accountId\":\"$(ACCT)\",\"ids\":null},\"0\"]]}" | cut -c1-500)"
docker logs sw 2>&1 | tail -5 | cut -c1-200
STD() { echo "{\"@type\":\"Stdout\",\"level\":\"$1\",\"ansi\":false,\"multiline\":false,\"enable\":true,\"lossy\":false,\"buffered\":false,\"events\":$2,\"eventsPolicy\":\"$3\"}"; }
EV='{"imap.connection-start":true,"smtp.connection-start":true,"auth.failed":true}'
echo "=== E1 one Stdout info exclude-none"; setup "[$(STD info '{}' exclude)]"; probe
echo "=== E2 info exclude + debug include(3 events)"; setup "[$(STD info '{}' exclude),$(STD debug "$EV" include)]"; probe
echo "=== E3 one Stdout debug include(3 events)"; setup "[$(STD debug "$EV" include)]"; probe
echo "=== E4 one Stdout debug exclude-none"; setup "[$(STD debug '{}' exclude)]"; probe
echo "=== E5 one Stdout trace include(3 events)"; setup "[$(STD trace "$EV" include)]"; probe
echo "=== E7 debug include FIRST, then info exclude"; setup "[$(STD debug "$EV" include),$(STD info '{}' exclude)]"; probe
LOGT='{"@type":"Log","path":"/var/lib/stalwart/trlog","prefix":"session","rotate":"daily","ansi":false,"multiline":false,"enable":true,"level":"debug","lossy":false,"events":'"$EV"',"eventsPolicy":"include"}'
echo "=== E6 Stdout info exclude + Log(file) debug include"; setup "[$(STD info '{}' exclude),$LOGT]"; probe
echo "files: $(docker exec sw sh -c 'ls /var/lib/stalwart/trlog 2>&1 | head -3'); lines: $(docker exec sw sh -c 'cat /var/lib/stalwart/trlog/session* 2>/dev/null | grep -c "auth.failed"')"
docker rm -f sw >/dev/null 2>&1; rm -rf "$W" 2>/dev/null || true
echo "== done"
