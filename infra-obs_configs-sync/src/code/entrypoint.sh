#!/bin/bash
# configs-sync (#1148): regenerate the consolidated + derived fleet JSONs and publish them to the
# data repo (repo as db). Loop: every SCHEDULE_MIN minutes. ONE pass: `entrypoint.sh once`.
# Token: GH_TOKEN from the env file; never logged, never put in a URL that is printed.
set -uo pipefail
W="${W:-/work}"
APP=/app
log() { printf '[%s] configs-sync: %s\n' "$(date '+%F %T')" "$*"; }

# #2241 the token reaches git through a credential helper that reads the environment: never a URL, argv or .git/config
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=credential.https://github.com.helper
export GIT_CONFIG_VALUE_0='!f() { test "$1" = get && printf "username=x-access-token\npassword=%s\n" "${GH_TOKEN:-}"; }; f'

# #2462 one network blip (early EOF, invalid index-pack) must not fail the pass: 3 tries, waiting 5s then 15s
retry() { # command...
  local wait
  for wait in ${RETRY_WAITS:-5 15}; do
    "$@" && return 0
    log "fetch failed; retrying in ${wait}s"; sleep "$wait"
  done
  "$@"
}

clone() { # repo dir
  local url="https://github.com/$1.git"
  if [ -d "$2/.git" ]; then git -C "$2" remote set-url origin "$url" && retry git -C "$2" fetch -q --depth 1 origin main && git -C "$2" reset -q --hard origin/main
  else retry git clone -q --depth 1 "$url" "$2"; fi
}

pass() {
  mkdir -p "$W"
  clone "$CONTAINERS_REPO" "$W/containers" || { log "clone containers failed"; return 1; }
  clone "$DATA_REPO" "$W/data" || { log "clone data failed"; return 1; }
  OUT="$W/out"; rm -rf "${OUT:?}"; mkdir -p "$OUT"
  SOURCE_COMMIT="$(git -C "$W/containers" rev-parse --short HEAD)" node "$APP/containers-declared.mjs" "$W/containers" "$OUT/containers-declared.json" || return 1
  # guard BEFORE publishing: no stale or overlapping container names ever reach the data repo
  node "$APP/containers-guard.mjs" "$W/containers" "$OUT/containers-declared.json" || { log "guard failed; nothing published"; return 1; }
  if [ "${MODE:-full}" = full ]; then
    clone "$INFRA_REPO" "$W/infra" || { log "clone infra failed"; return 1; }
    # the derive reads the APK manifest of the Android repo as a sibling of the checkout: /work/cloud-u-android
    # the repo-map deriver reads I_cloud/repos.json (a public submodule of the infra repo)
    retry git -C "$W/infra" submodule update -q --init --depth 1 I_cloud || { log "submodule I_cloud failed"; return 1; }
    clone "${ANDROID_REPO:-diegonmarcos/cloudy-u-android}" "$W/cloud-u-android" || { log "clone android failed"; return 1; }
    rm -rf "$W/infra/a_solutions"; ln -s "$W/containers" "$W/infra/a_solutions"
    # the derive code is ESM (tsx): it resolves `yaml`, `ajv`, `nunjucks` by walking UP from its own directory, and ESM ignores
    # NODE_PATH, so the globally installed packages are made visible at the checkout root (#2178: the full pass died with
    # ERR_MODULE_NOT_FOUND 'yaml' without this)
    ln -sfn "$(npm root -g)" "$W/infra/node_modules"
    (cd "$W/infra" && bash 1_cloud-configs/build.sh all) || { log "1_cloud-configs derive failed"; return 1; }
    D="$W/infra/1_cloud-configs/dist"
    cp "$D"/_cloud-data-consolidated.json "$D"/cloud-fleet-*.json "$D"/mesh-snapshot.json "$D"/watchdog.json "$OUT/" 2>/dev/null
    mkdir -p "$OUT/build"; cp "$D"/build-*.json "$OUT/build/" 2>/dev/null
  fi
  # replace the published files; keep README and .git. build/ is only produced by a full pass: a containers-only pass
  # (the fallback of the GitHub Actions run) must not delete the last full pass's per-app build-*.json
  [ "${MODE:-full}" = full ] && rm -rf "$W/data/build"
  cp -r "$OUT"/. "$W/data/"
  cd "$W/data" || return 1
  git add -A
  if git diff --cached --quiet; then log "no change"; touch "$W/last-ok"; return 0; fi
  git -c user.name="configs-sync" -c user.email="configs-sync@users.noreply.github.com" \
    commit -q -m "configs-sync: regenerate fleet JSONs" && git push -q origin HEAD:main || { log "push failed"; return 1; }
  log "published"; touch "$W/last-ok"
}

if [ "${1:-}" = once ]; then pass; exit $?; fi
while true; do pass || true; sleep $(( ${SCHEDULE_MIN:-15} * 60 )); done
