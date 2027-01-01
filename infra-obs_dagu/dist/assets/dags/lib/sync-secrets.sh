#!/bin/bash
# sync-secrets.sh (#2202): mirror the SOPS-encrypted secrets collected by cloudy-t-infra's declared engine into the private repo
# cloud-me-pvt-vault. Secrets stay ENCRYPTED end to end: nothing is decrypted to disk and nothing but file names and counts is printed.
#
# Env (the DAG declares them):
#   CLOUD_SOURCE_DIR  clone of cloudy-t-infra (+ a_solutions = cloudy-u-containers)
#   ENGINE_REL        engine path inside it           (default 2_secrets/src/engines/secrets.sh)
#   BUILDS_REL        collected encrypted files       (default 2_secrets/src/builds)
#   MIRROR_DIR        local checkout of the mirror repo
#   MIRROR_REPO       url of the mirror repo           (cloud-me-pvt-vault)
#   MIRROR_PATH       folder inside the mirror repo    (default Shared/secrets-mirror)
#   GIT_SSH_COMMAND   the credential the DAG already declares for its pushes (never another one)
# Exit: 0 ok / nothing to do, 1 failure (verification, shrink guard, git), 2 engine path missing.
set -eu
SRC=${CLOUD_SOURCE_DIR:?CLOUD_SOURCE_DIR not set}
ENGINE_REL=${ENGINE_REL:-2_secrets/src/engines/secrets.sh}
BUILDS_REL=${BUILDS_REL:-2_secrets/src/builds}
ENGINE="$SRC/$ENGINE_REL"
BUILDS="$SRC/$BUILDS_REL"
MIRROR=${MIRROR_DIR:?MIRROR_DIR not set}
REPO=${MIRROR_REPO:?MIRROR_REPO not set}
SUB=${MIRROR_PATH:-Shared/secrets-mirror}

# 1. the engine path must exist and run: a clear message instead of a bare exit 127
if [ ! -x "$ENGINE" ]; then
  echo "ERROR: secrets engine path missing or not executable: $ENGINE_REL (looked in $SRC)" >&2
  exit 2
fi

count() { find "$1" -maxdepth 1 -name '*.yaml' -type f 2>/dev/null | wc -l | tr -d ' '; }
tracked=$(count "$BUILDS")

# 2. collect. The engine rebuilds BUILDS from every secrets*.yaml under a_solutions + b_infra (and wipes BUILDS first). Since #1064
#    the public containers repo carries none, so on 2026-12-18 a sync found 2 sources for 33 tracked files and added a template.
#    Run the engine only when the sources cover the whole tracked set; otherwise leave BUILDS (the tracked, collected set) alone.
sources=$(find "$SRC/a_solutions" "$SRC/b_infra" -name 'secrets*.yaml' -not -path '*/dist/*' -not -path '*/node_modules/*' -type f 2>/dev/null | wc -l | tr -d ' ')
if [ "$sources" -ge "$tracked" ] && [ "$sources" -gt 0 ]; then
  "$ENGINE" sync "$SRC" >/dev/null
else
  echo "NOTE: $sources secrets*.yaml under a_solutions/b_infra for $tracked tracked files: not running the engine sync, mirroring the tracked set of $BUILDS_REL"
fi
total=$(count "$BUILDS")
[ "$total" -gt 0 ] || { echo "ERROR: no encrypted secrets found in $BUILDS_REL" >&2; exit 1; }

# 3. verify every file: non-empty, parses, carries SOPS metadata (never prints a value)
# #2202 a file declared retired (cloudy-t-infra 2_secrets/build.json retired_files) is accepted BY NAME while it stays empty; anything
# else that fails below still fails the run, and a retired file that gets content is verified like every other.
RETIRED=$(jq -r '.retired_files // {} | keys[]' "$SRC/2_secrets/build.json" 2>/dev/null || true)
bad=0
for f in "$BUILDS"/*.yaml; do
  n=$(basename "$f")
  if [ ! -s "$f" ] && printf '%s\n' "$RETIRED" | grep -qxF "$n"; then echo "retired (declared): $n"; continue; fi
  if [ ! -s "$f" ]; then echo "BAD $n: empty file" >&2; bad=$((bad+1)); continue; fi
  if ! grep -q -E '^sops:|"sops":' "$f"; then echo "BAD $n: no SOPS metadata (not encrypted?)" >&2; bad=$((bad+1)); continue; fi
  if command -v python3 >/dev/null 2>&1 && python3 -c 'import yaml' 2>/dev/null; then
    python3 -c 'import sys,yaml; d=yaml.safe_load(open(sys.argv[1])); sys.exit(0 if isinstance(d,dict) and "sops" in d else 1)' "$f" 2>/dev/null \
      || { echo "BAD $n: does not parse as a YAML mapping with a sops block" >&2; bad=$((bad+1)); continue; }
  fi
done
if [ "$bad" -gt 0 ]; then echo "ERROR: $bad of $total secret files failed verification; nothing was mirrored" >&2; exit 1; fi
echo "verified $total encrypted files (non-empty, parse, SOPS metadata)"

# 4. mirror checkout: the repo as it is on origin/main
if [ ! -d "$MIRROR/.git" ]; then git clone -q --depth 1 "$REPO" "$MIRROR"; fi
git -C "$MIRROR" config user.name dagu-bot
git -C "$MIRROR" config user.email no-reply@diegonmarcos.com
git -C "$MIRROR" fetch -q --depth 1 origin main
git -C "$MIRROR" reset -q --hard origin/main
# #2517 the vault's Shared/ is becoming Secrets/: write where the checkout keeps it, never recreate the old dir.
if [ -d "$MIRROR/Secrets" ]; then case "$SUB" in Shared/*) SUB="Secrets/${SUB#Shared/}" ;; esac; fi

# 5. copy, never shrink (a file that left the source stays in the mirror until a person removes it); the rest are overwritten
existing=$(count "$MIRROR/$SUB")
if [ "$total" -lt "$existing" ]; then
  echo "ERROR: the mirror would shrink from $existing to $total files; refusing (restore the sources first)" >&2
  exit 1
fi
mkdir -p "$MIRROR/$SUB"
cp "$BUILDS"/*.yaml "$MIRROR/$SUB/"

# 6. commit only when the content changed, then push with the DAG's declared credential
git -C "$MIRROR" add -A -- "$SUB"
if git -C "$MIRROR" diff --cached --quiet; then echo "No secret changes: nothing to commit ($total files)"; exit 0; fi
git -C "$MIRROR" diff --cached --name-status -- "$SUB" | cut -c1-120
git -C "$MIRROR" commit -q -m "secrets mirror: $total encrypted files from cloudy-t-infra 2_secrets ($(date -u +%Y-%m-%dT%H:%M:%SZ))"
git -C "$MIRROR" push -q origin HEAD:main
echo "Pushed the secrets mirror ($total files) to ${REPO##*/}"
