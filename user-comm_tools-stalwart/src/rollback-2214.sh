#!/usr/bin/env bash
# rollback-2214.sh — #2214 the one-command rollback of the M1b folder-tree apply.
#
# After M1b, mail-rules-general.json is the declared 10/20/30/40 tree and the previous live rules are kept
# verbatim as mail-rules-general.pre2214.json. This puts the previous rules back and adds the tree's
# reverse renames (folder_renames.rollback, new -> old) to their folder_renames.map, so the sorter renames
# every folder back IN PLACE (mail kept). What a rename cannot express is re-derived by the restored rules
# themselves: views are recomputed every pass, merged siblings (VPS Google, VPS Git) are re-filed by their
# own routing rules, sender tags regroup on the next full rescan. Then it regenerates the artifacts.
# Commit the three files it prints and push: Ship deploys it like any rules change.
#
# Usage: bash rollback-2214.sh [--dir DIR] [--no-derive]     (DIR defaults to this script's directory)
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; DERIVE=1
while [ $# -gt 0 ]; do case "$1" in --dir) DIR="$2"; shift 2;; --no-derive) DERIVE=0; shift;; *) echo "unknown arg $1" >&2; exit 2;; esac; done
CUR="$DIR/mail-rules-general.json"; PRE="$DIR/mail-rules-general.pre2214.json"
[ -f "$PRE" ] || { echo "rollback-2214: no $PRE (M1b not applied?)" >&2; exit 1; }
python3 - "$CUR" "$PRE" <<'PY'
import json, sys
cur, pre = sys.argv[1], sys.argv[2]
c, p = json.load(open(cur)), json.load(open(pre))
rev = c.get("folder_renames", {}).get("rollback")
if not rev:
    sys.exit("rollback-2214: the current rules carry no folder_renames.rollback (already rolled back?)")
m = p.setdefault("folder_renames", {}).setdefault("map", {})
clash = sorted(k for k in rev if k in m and m[k] != rev[k])
if clash:
    sys.exit("rollback-2214: reverse renames clash with the previous map: %s" % clash)
m.update(rev)
p["folder_renames"]["map"] = dict(sorted(m.items()))
p["folder_renames"]["_doc_rollback_2214"] = "#2214 rollback: the reverse renames of the declared tree (new -> old), merged by rollback-2214.sh."
open(cur, "w").write(json.dumps(p, ensure_ascii=False, indent=2) + "\n")
print("rollback-2214: %s restored from %s with %d reverse renames" % (cur, pre, len(rev)))
PY
if [ "$DERIVE" = 1 ]; then node "$DIR/../../_shared/lib/derive-mail-rules.ts"; fi
echo "commit: $CUR, ../dist/assets/mail-rules.json, templates/default.sieve.tpl (and keep $PRE)"
