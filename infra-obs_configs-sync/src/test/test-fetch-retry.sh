#!/bin/bash
# #2462 entrypoint.sh retries every git fetch/clone/submodule fetch: one network blip does not fail the pass, three do.
# The whole `entrypoint.sh once` runs against fake git/node/npm. Mutants go red.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
SRC="$HERE/../code/entrypoint.sh"
TMP="$(mktemp -d)"; trap 'rm -r "$TMP"' EXIT
mkdir "$TMP/bin"
# git: the network operation whose arguments contain $BLIP fails the first $FAILS times
cat > "$TMP/bin/git" <<'FAKE'
#!/bin/bash
case " $* " in
  *" clone "*|*" fetch "*|*" submodule "*)
    if [[ " $* " == *"$BLIP"* ]]; then
      echo x >> "$STATE/tries"
      if [ "$(wc -l < "$STATE/tries")" -le "$FAILS" ]; then echo "fatal: early EOF" >&2; exit 128; fi
    fi ;;
esac
if [[ " $* " == *" clone "* ]]; then
  dir="${@: -1}"; mkdir -p "$dir/.git" "$dir/1_cloud-configs/dist"; echo true > "$dir/1_cloud-configs/build.sh"
fi
exit 0
FAKE
printf '#!/bin/sh\nexit 0\n' > "$TMP/bin/node"
printf '#!/bin/sh\necho /nowhere\n' > "$TMP/bin/npm"
chmod +x "$TMP"/bin/*

run() { # script blip fails [existing-checkout]
  STATE="$TMP/s"; rm -rf "$STATE"; mkdir -p "$STATE/w"
  [ -z "${4:-}" ] || mkdir -p "$STATE/w/containers/.git"
  RC=0
  env PATH="$TMP/bin:$PATH" STATE="$STATE" W="$STATE/w" BLIP="$2" FAILS="$3" RETRY_WAITS="0 0" MODE=full \
    DATA_REPO=o/data CONTAINERS_REPO=o/containers INFRA_REPO=o/infra bash "$1" once > "$STATE/log" 2>&1 || RC=$?
  TRIES=$(wc -l < "$STATE/tries" 2>/dev/null || echo 0)
}
ok=1
check() { if ! eval "$2"; then echo "FAIL: $1"; ok=0; fi; }

for blip in o/containers.git o/data.git o/infra.git cloudy-u-android.git "submodule"; do
  run "$SRC" "$blip" 2
  check "two blips on $blip pass on the third try" '[ $RC = 0 ] && [ $TRIES = 3 ]'
  run "$SRC" "$blip" 3
  check "three failures on $blip fail the pass" '[ $RC != 0 ] && [ $TRIES = 3 ]'
done
run "$SRC" " fetch " 1 existing
check "a blip on the fetch of an existing checkout passes" '[ $RC = 0 ] && [ $TRIES = 2 ]'
check "the default is 3 tries with backoff" 'grep -qF '\''${RETRY_WAITS:-5 15}'\'' "$SRC"'

# mutants
sed 's/retry git clone/git clone/' "$SRC" > "$TMP/m.sh"
run "$TMP/m.sh" cloudy-u-android.git 1
check "mutant: a clone without retry is caught" '[ $RC != 0 ]'
sed 's/^  "\$@"$/  return 0/' "$SRC" > "$TMP/m.sh"
run "$TMP/m.sh" cloudy-u-android.git 9
check "mutant: a swallowed final failure is caught" '[ $RC = 0 ]'

[ $ok = 1 ] || { cat "$TMP/s/log"; exit 1; }
echo "test-fetch-retry: OK"
