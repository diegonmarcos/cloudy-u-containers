#!/usr/bin/env bash
# ╔══════════════════════════════════════════════════════════════════╗
# ║ derive-mail-rules.ts test runner — golden-file + sanity checks.  ║
# ║                                                                  ║
# ║ Modes:                                                           ║
# ║   ./run-tests.sh           — diff against golden/ (CI mode)     ║
# ║   ./run-tests.sh --update  — regenerate golden/ (after intent)  ║
# ║                                                                  ║
# ║ Inputs: Stalwart's canonical rule files (authoritative source).  ║
# ╚══════════════════════════════════════════════════════════════════╝
set -euo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
CANON_DIR="$HERE/../../../user-comm_tools-stalwart/src"
GENERAL="$CANON_DIR/mail-rules-general.json"
PROFILE="$CANON_DIR/mail-rules-profile-diego.json"
GOLDEN_DIR="$HERE/golden"
DERIVER="$HERE/../derive-mail-rules.ts"

UPDATE=0
[[ "${1:-}" == "--update" ]] && UPDATE=1

[[ -f "$GENERAL" ]] || { echo "missing: $GENERAL" >&2; exit 1; }
[[ -f "$PROFILE" ]] || { echo "missing: $PROFILE" >&2; exit 1; }
command -v node             >/dev/null || { echo "node required"            >&2; exit 1; }
command -v jq              >/dev/null || { echo "jq required"              >&2; exit 1; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# The emitter writes both artifacts itself. This used to be
# `nix-instantiate --eval --strict --json | jq -r .sieve`, which is also why
# the old sieve golden carried a trailing blank line the real file never had:
# jq -r appends a newline to a string that already ended in one.
#
# Plain `node`, not `tsx`: the CI runner (.github/workflows/per-service-tests.yml)
# sets up Node 24 and nothing else, and Node's own native TS type-stripping is
# what the sibling per-service testers already rely on ("declared `node
# <file>.ts` cmd needs no flag") -- tsx was never installed there, so a `tsx`
# requirement here meant this suite could only ever fail closed if it were
# ever wired into CI. derive-mail-rules.ts had to drop __dirname/require.main
# (ESM-only under native type-stripping) to make this work; see its own diff.
node "$DERIVER" --emit "$TMP"

mkdir -p "$GOLDEN_DIR"

diff_file() {
  local name="$1" new="$2" golden="$GOLDEN_DIR/$1"
  if (( UPDATE )); then
    cp "$new" "$golden"
    echo "updated: $name"
    return 0
  fi
  if [[ ! -f "$golden" ]]; then
    echo "FAIL: golden/$name missing. Run with --update to capture baseline." >&2
    return 1
  fi
  if ! diff -u "$golden" "$new"; then
    echo "FAIL: $name drift vs golden." >&2
    return 1
  fi
  echo "ok: $name"
}

FAIL=0
diff_file stalwart.sieve "$TMP/stalwart.sieve" || FAIL=1
diff_file maddy.json     "$TMP/maddy.json"     || FAIL=1

# ── Structural assertions (not golden — always enforced) ───────────

assert() { local msg="$1"; shift; if "$@"; then echo "ok: $msg"; else echo "FAIL: $msg" >&2; FAIL=1; fi; }

# Sender-axis rules only (no `axis` key): the G0 _ AUTH rules carry axis "auth" and are asserted on their own below.
MADDY_RULE_COUNT="$(jq '[.rules[] | select(.axis == null)] | length' "$TMP/maddy.json")"

# The artifacts are COMMITTED, so nothing forces a regenerate when someone
# edits a canonical. Without this, a rule change lands in git while the sieve
# and both mail-rules.json files still describe the previous one -- and the
# only symptom is mail filed by rules that are no longer in the repo.
artifacts_current() { node "$DERIVER" --check >/dev/null 2>&1; }
assert "committed artifacts match the canonicals (else: node _shared/lib/derive-mail-rules.ts)" \
  artifacts_current

assert "no duplicate rule ids in general+profile" \
  test "$(jq -r '.rules[].id' "$GENERAL" "$PROFILE" | sort | uniq -d | wc -l)" = 0

# Stale since the unified-inbox/sender-view redesign (toMaddyJson's own
# comment: "Deliberately NOT derived from inbox_copy.enabled"). maddy.json's
# `rules` are the F* SENDER-AXIS VIEWS, not the canonical rules[] filtered by
# engines.maddy -- that link broke when Maddy stopped routing per-rule and
# started doing unified-inbox + one COPY per matched sender view. Verified
# against baseline (HEAD before #502): this was already wrong, 12 actual vs
# 56 expected under the old formula, for the same reason. The invariant that
# is still true: one maddy rule per declared sender-axis view.
SENDER_VIEW_COUNT="$(jq '[.filters.views[] | select(.axis=="sender")] | length' "$GENERAL")"
assert "maddy rule count = number of declared sender-axis (F*) views ($SENDER_VIEW_COUNT)" \
  test "$MADDY_RULE_COUNT" = "$SENDER_VIEW_COUNT"

assert "every maddy rule has resolved folder or flags (not both empty)" \
  test "$(jq '[.rules[] | select((.folder == null or .folder == "") and ((.flags // []) | length == 0))] | length' "$TMP/maddy.json")" = 0

# Same stale premise as above, fixed the same way: a maddy rule's folder is a
# sender-view display name (Fa.../Fl.../Fz...), never a general.folders entry
# -- those are two different namespaces by design (numeric routes vs. F*
# sender classification) and always were.
assert "every maddy route's folder is a declared sender-axis view" \
  test "$(jq --slurpfile g "$GENERAL" '
    ([$g[0].filters.views[] | select(.axis=="sender") | .folder]) as $declared
    | [.rules[] | select(.folder != null and .axis == null) | .folder] | unique
    | map(. as $f | select($declared | index($f) | not))
    | length
  ' "$TMP/maddy.json")" = 0

# G0 _ AUTH, kept by #2214 as 4G LOGIN under META (decision 3): the three auth rules exist, are derived from the
# declared pattern set (classes Ga / Gb / Gc, folders 4G1 / 4G2 / 4G3 by the axis' folder override), and the
# pattern parity test (auth_patterns_parity.py) holds them to it, including the exclusivity of the three classes.
assert "maddy carries exactly three auth-axis rules: 4G1 Code (Ga), 4G2 Link to auth (Gb), 4G3 No Auth (Gc)" \
  test "$(jq -r '[.rules[] | select(.axis == "auth") | .folder[0:3]] | join(",")' "$TMP/maddy.json")" = "4G1,4G2,4G3"
assert "G0 _ AUTH parity: rules == declared patterns, classes exclusive" \
  env MAIL_RULES_GENERAL="$GENERAL" python3 "$HERE/auth_patterns_parity.py" "$TMP/maddy.json"

# ── Server axis => JMAP folders + JMAP filter views ───────────────
# G0 _ AUTH first shipped to the Maddy sorter only: the server copied mail into
# Ga/Gb/Gc, but the Stalwart jmap-sorter -- the engine that creates the JMAP
# mailboxes and keeps filter-view membership on new mail -- never heard of it,
# so no JMAP client (Cloud Mail, webmail) had the folders. Every folder an
# engine files into must therefore exist in the Stalwart artifact as a filter
# view nested under a declared X0 section header, with the SAME predicate.
# #2214: the META axis headers of the declared tree (4A___ .. 4H___, the children of the 40___ META root) are the
# section headers of that tree; the pattern-derived 4G___ LOGIN is also a filters.section_header.
NO_JMAP_VIEW="$(jq -rn --slurpfile m "$TMP/maddy.json" --slurpfile r "$TMP/stalwart-rules.json" '
  $r[0] as $s
  | ($s.filters.views | map({key: .folder, value: .}) | from_entries) as $views
  | ([$s.root_folders[] | select(startswith("40___"))]) as $meta
  | (($s.filters.section_headers // []) + [$s.folder_parents | to_entries[] | select(.value as $v | $meta | index($v)) | .key]) as $headers
  | [ $m[0].rules[]
      | . as $rule
      | select( ($views[$rule.folder] == null)
             or (($headers | index($s.folder_parents[$rule.folder] // "")) == null)
             or ($rule.axis != null and $views[$rule.folder].predicate != $rule.when) )
      | $rule.folder ]
  | unique | join(", ")
')"
assert "every server-filed axis folder is a JMAP filter view under its META axis header, same predicate (missing: ${NO_JMAP_VIEW:-none})" \
  test -z "$NO_JMAP_VIEW"

AXIS_DECL_GAPS="$(jq -rn --slurpfile g "$GENERAL" --slurpfile r "$TMP/stalwart-rules.json" '
  [ ($g[0].filters.axes_from_patterns // [])[]
    | . as $a
    | select( (($a.engines // []) | index("maddy") | not)
           or (($a.engines // []) | index("stalwart") | not)
           or (($r[0].filters.section_headers | index($a.header)) == null)
           or ([$r[0].filters.views[] | select(.axis == $a.axis)] | length) == 0 )
    | $a.header ]
  | join(", ")
')"
assert "every axes_from_patterns axis names both engines and has JMAP folders + views (gaps: ${AXIS_DECL_GAPS:-none})" \
  test -z "$AXIS_DECL_GAPS"

# The compiler itself must refuse a one-engine axis, not just this suite.
refuses_one_engine_axis() {
  ! node --input-type=module -e '
    const m = await import(process.argv[1]);
    m.expandPatternAxes({ views: [], section_headers: [], axes_from_patterns: [
      { axis: "auth", header: "G0 _ AUTH", patterns: "_shared/mail-auth-patterns.json", engines: ["maddy"] } ] });
  ' "$DERIVER" >/dev/null 2>&1
}
assert "derive-mail-rules.ts refuses an axis declared for the Maddy engine only" refuses_one_engine_axis

AUTH_LANDINGS="$(node --input-type=module -e '
import fs from "node:fs";
const views = JSON.parse(fs.readFileSync(process.argv[1], "utf8")).filters.views.filter((v) => v.axis === "auth");
const ev = (p, s) => {
  if ("any_of" in p) return p.any_of.some((c) => ev(c, s));
  if ("all_of" in p) return p.all_of.every((c) => ev(c, s));
  if ("not" in p) return !ev(p.not, s);
  return s !== null && p.values.some((v) => s.toLowerCase().includes(v.toLowerCase()));
};
// #2214 classes Ga / Gb / Gc file into 4G1 / 4G2 / 4G3 (the axis kept as 4G LOGIN, decision 3).
const fx = [["Your Verification Code is ready", "4G1"], ["Please verify your email", "4G2"],
            ["Reset your password: your code inside", "4G1"], ["Weekly newsletter", "4G3"], [null, "4G3"]];
const bad = [];
for (const [s, want] of fx) {
  const hits = views.filter((v) => ev(v.predicate, s)).map((v) => v.folder.slice(0, 3));
  if (hits.length !== 1 || hits[0] !== want) bad.push(`${s}=[${hits.join("|")}]`);
}
if (views.length !== 3) bad.push(`views=${views.length}`);
console.log(bad.join(" "));
' "$TMP/stalwart-rules.json")"
assert "each fixture Subject lands in exactly one 4G LOGIN (was G0 _ AUTH) JMAP view, the right one (bad: ${AUTH_LANDINGS:-none})" \
  test -z "$AUTH_LANDINGS"

# A+B architectural contract:
# • Maddy = A only (INBOX copy + one of 7 category folders, NO tags).
# • Stalwart = A + B (routes + tag system via IMAP keywords).
# Any rule that gives Maddy a flag breaks the contract. Enforce here, not
# only in prose, so future edits can't silently reintroduce tag-emission.
assert "A+B contract: no Maddy rule emits flags" \
  test "$(jq '[.rules[] | select((.flags // []) | length > 0)] | length' "$TMP/maddy.json")" = 0

assert "A+B contract: no Maddy rule is flags-only (tag-like leak)" \
  test "$(jq '[.rules[] | select(.folder == null or .folder == "")] | length' "$TMP/maddy.json")" = 0

assert "A+B contract: every canonical tag|meta rule drops in Maddy" \
  test "$(jq -s '
    [ (.[0].rules + .[1].rules)[]
      | select((.kind == "tag" or .kind == "meta") and .engines.maddy != "drop") ]
    | length
  ' "$GENERAL" "$PROFILE")" = 0

assert "A+B contract: every canonical route rule is route_only or full in Maddy with no flags leak" \
  test "$(jq -s '
    [ (.[0].rules + .[1].rules)[]
      | select(.kind == "route" and .engines.maddy == "full") ]
    | length
  ' "$GENERAL" "$PROFILE")" = 0

assert "sieve starts with require" \
  grep -q '^require \[' "$TMP/stalwart.sieve"

# Derive the fallback folder from the data, not a literal: hardcoding the
# display name silently rotted through the Aa->91 folder rename. Read from the
# EMITTED rules, and as a full path — the fallback folder is nested under its
# section header, so the bare display name is no longer what Sieve addresses.
FALLBACK_FOLDER="$(jq -rn --slurpfile r "$TMP/stalwart-rules.json" '
  def fullpath($p; $n): if $p[$n] then fullpath($p; $p[$n]) + "/" + $n else $n end;
  $r[0] as $rules
  | fullpath($rules.folder_parents; $rules.routing_default)
')"
assert "sieve has fallback fileinto to routing_default ($FALLBACK_FOLDER)" \
  grep -qF "fileinto :copy \"$FALLBACK_FOLDER\";" "$TMP/stalwart.sieve"

# Spec (#2214 declared tree): each routed leaf folder = its declared code (2A1___, 2A2, 2AZ, 2C2: digit, then
# one or two code characters, a header code ending in ___) + ONE space + non-space. 92 Archive is the one
# exception: a system mailbox outside the tree (decision 2), it keeps its live #2180 name, 2-char prefix + FOUR
# spaces. Each folders_ui entry = 2-char prefix + ONE space + non-space. Validates the exact naming declared;
# any future edit that collapses spaces or adds them fails the suite.
assert "folders spacing: every leaf matches '^<code> X…' (92 Archive keeps '^92    X…')" \
  test "$(jq '.folders.archive as $a | [.folders | to_entries[] | select(if .key == "archive" then (.value | test("^[0-9]{2}    [^ ]") | not) else (.value | test("^[0-9][0-9A-Z]{1,2}(___)? [^ ]") | not) end)] | length' "$GENERAL")" = 0

assert "folders_ui spacing: every parent matches '^AZ X…'" \
  test "$(jq '[.folders_ui[] | select(test("^[0-9A-Za-z]{2} [^ ]") | not)] | length' "$GENERAL")" = 0

assert "folders_ui: the four numeric section headers (10 ADMIN, 20 INFORMS, 40 C3, 90 OTHERS) stay retired (#2180); the explicit folder_children tree is the #2214 one with its four roots" \
  test "$(jq '(.folders_ui | length) == 0
    and ([.root_folders[]] == ["10___ 📇 SENDER", "20___ 📁 PROJ", "30___ 🔀 PIPES", "40___ ⚙️ META"])
    and ([.root_folders[] as $r | .folder_children | has($r)] | all)
    and (.folder_children | has("00___ 📁 PROJ") | not)' "$GENERAL")" = true

# Folder taxonomy and rule set are two sources of truth that can drift apart
# silently (14/23 were declared with zero routing rules for a while and
# nothing caught it). Fail the build if any declared folder — other than the
# fallback (routing_default) and the manual archive destination — has no
# rule targeting it anywhere in general+profile.
UNREACHABLE_FOLDERS="$(jq -nr --slurpfile g "$GENERAL" --slurpfile p "$PROFILE" '
  ($g[0].folders | to_entries) as $folders
  | (($g[0].rules + $p[0].rules) | map(select(.kind=="route") | .actions.copy_to) | unique) as $targeted
  | [ $folders[]
      | select(.key != $g[0].routing_default and .key != "archive")
      | .key as $k
      | select(($targeted | index($k)) | not)
      | $k ]
  | join(", ")
')"
assert "every non-fallback, non-archive folder is targeted by at least one route rule (unreachable: ${UNREACHABLE_FOLDERS:-none})" \
  test -z "$UNREACHABLE_FOLDERS"

# The assertion's own name was the spec; the body never read inbox_copy.enabled
# and just demanded the flag unconditionally. That was always wrong for THIS
# account's actual, deliberate setting -- inbox_copy.enabled is false (its own
# doc: shared-keywords JMAP objects mean addflag \Seen here marks every
# category copy read too, defeating unread counts everywhere) -- so verified
# against baseline this failed on HEAD as well, for the same reason. Branch on
# the real value instead of asserting one side of it as a constant.
INBOX_COPY_ENABLED="$(jq -r '.inbox_copy.enabled // false' "$GENERAL")"
if [[ "$INBOX_COPY_ENABLED" == "true" ]]; then
  assert "sieve has inbox-read addflag on routes (inbox_copy.enabled=true)" \
    test "$(grep -c 'addflag "\\\\Seen"' "$TMP/stalwart.sieve")" -gt 0
else
  assert "sieve has NO inbox-read addflag on routes (inbox_copy.enabled=false: category copies stay unread)" \
    test "$(grep -c 'addflag "\\\\Seen"' "$TMP/stalwart.sieve")" = 0
fi

# ── Folder tree / Sieve path agreement ────────────────────────────
# In IMAP a mailbox's hierarchy IS its name, so the moment a folder is nested
# every Sieve `fileinto` naming it by the old flat path goes stale. It still
# COMPILES -- and when the routes carried `:create`, delivery then made a
# second, top-level folder of that name and filed the mail there instead
# (#2214: they no longer do; a missing target now falls back to INBOX, which
# is still mail filed somewhere he will not look for it).
# These assertions are the only thing standing between "folder nested" and
# "mail silently filed somewhere he will not look".

RULES_JSON="$TMP/stalwart-rules.json"

# Fail closed: an empty tree must abort, not quietly pass every check below.
assert "folder_parents is non-empty (tree resolved)" \
  test "$(jq '.folder_parents | length' "$RULES_JSON")" -gt 0

# Full path of a folder, walking folder_parents to the root.
JQ_PATHS='
  def fullpath($p; $n): if $p[$n] then fullpath($p; $p[$n]) + "/" + $n else $n end;
  . as $r | $r.folder_parents as $p
'

# Every fileinto target must equal the full path its own leaf resolves to.
# Catches both directions: a flat path left behind after nesting, and a path
# that nests a folder the tree says is at ROOT.
STALE_PATHS="$(jq -rn --slurpfile r "$RULES_JSON" --rawfile sieve "$TMP/stalwart.sieve" '
  def fullpath($p; $n): if $p[$n] then fullpath($p; $p[$n]) + "/" + $n else $n end;
  $r[0].folder_parents as $p
  | [ $sieve
      | [scan("fileinto :copy \"([^\"]*)\"")]
      | flatten | unique | .[]
      | . as $target
      | ($target | split("/") | last) as $leaf
      | select(fullpath($p; $leaf) != $target)
      | "\($target)  (should be: \(fullpath($p; $leaf)))" ]
  | join("; ")
')"
assert "every sieve fileinto path matches the folder tree (stale: ${STALE_PATHS:-none})" \
  test -z "$STALE_PATHS"

# A parent that is not itself a declared mailbox is never created (the
# mailbox tree below is the declared set) -- and, when the routes carried
# :create, was created implicitly by Sieve and reaped as undeclared.
UNDECLARED_PARENTS="$(jq -r '
  ( (.folders_ui // []) + ((.filters.section_headers) // []) + (.root_folders // [])
    + ((.sender_tags.groups // []) | map(.name)) + ((.sender_tags.fallback // {}) | [.name // empty])
    + ((.folders // {}) | to_entries | map(.value))
    + ((.folder_groups // []) | map(.name))
    + ((.folder_groups // []) | map((.children // {}) | to_entries | map(.value)) | flatten)
    + ((.folder_parents // {}) | keys)
    + (((.filters.views) // []) | map(.folder)) ) as $declared
  | [ (.folder_parents // {}) | to_entries[] | .value
      | select(. as $v | $declared | index($v) | not) ]
  | unique | join(", ")
' "$RULES_JSON")"
assert "every folder_parents parent is itself a declared mailbox (undeclared: ${UNDECLARED_PARENTS:-none})" \
  test -z "$UNDECLARED_PARENTS"

# ── #2214 the declared tree exists before the Sieve that files into it ──
# Stalwart v0.16.5 answers `fileinto :create` with mailbox_create_path
# (email/src/sieve/ingest.rs -> mailbox/manage.rs): every path component from
# the first missing one is created anew. On the M1b deploy the new script went
# live before the sorter had renamed the old folders, a CI mail built a second
# `2A3F-2 Build` chain, and the old cleanup emptied the renamed copy into Inbox.
# So: the script carries NO :create (a missing target falls back to INBOX), and
# activate.sh creates mailbox-tree.json -- exactly the sorter's declared set --
# before it uploads the script (apply-mailbox-tree.py, test-apply-mailbox-tree.py).
TREE_JSON="$TMP/mailbox-tree.json"
assert "#2214 the emitted sieve carries no :create anywhere (count $(grep -c ':create' "$TMP/stalwart.sieve"))" \
  test "$(grep -c ':create' "$TMP/stalwart.sieve")" = 0
# Every fileinto has the one form the scans above and below read, so no target escapes them.
SIEVE_FILEINTO="$(grep -v -e '^ *#' -e '^require ' "$TMP/stalwart.sieve" | grep -c 'fileinto')"
assert "#2214 every sieve fileinto is 'fileinto :copy \"<path>\";' ($SIEVE_FILEINTO fileinto statements)" \
  test "$SIEVE_FILEINTO" = "$(grep -cE '^ *fileinto :copy "[^"]+";$' "$TMP/stalwart.sieve")" \
    -a "$(grep -cE '^ *fileinto :copy "[^"]+";$' "$TMP/stalwart.sieve")" -gt 0
TREE_CHECK="$(python3 - "$RULES_JSON" "$TREE_JSON" "$TMP/stalwart.sieve" <<'PYT'
import json, re, sys
rules, tree = (json.load(open(p)) for p in sys.argv[1:3]); sieve = open(sys.argv[3]).read()
par = rules["folder_parents"]
st = rules.get("sender_tags") or {}
declared = (list((rules.get("folders") or {}).values())
    + [x for g in rules.get("folder_groups") or [] for x in [g["name"], *g["children"].values()]]
    + list(rules.get("folders_ui") or []) + list(rules.get("root_folders") or [])
    + list((rules.get("filters") or {}).get("section_headers") or [])
    + [v["folder"] for v in (rules.get("filters") or {}).get("views") or [] if not v.get("internal")]
    + [g["name"] for g in (st.get("groups") or []) + ([st["fallback"]] if st.get("fallback") else [])]
    + list(par) + list(par.values()))
names = [e["name"] for e in tree["tree"]]
pos = {n: i for i, n in enumerate(names)}
out = []
def check(ok, msg): out.append(("OK|" if ok else "FAIL|") + msg)
check(len(names) == len(set(names)), f"mailbox-tree names are unique ({len(names)} entries)")
check(set(names) == set(declared), f"mailbox-tree is exactly the sorter's declared set ({len(set(names))} vs {len(set(declared))}; missing {sorted(set(declared)-set(names))[:3]}, extra {sorted(set(names)-set(declared))[:3]})")
bad = [e["name"] for e in tree["tree"] if e["parent"] != par.get(e["name"])]
check(not bad, f"every mailbox-tree parent is its folder_parents parent (wrong: {bad[:3]})")
late = [e["name"] for e in tree["tree"] if e["parent"] and pos.get(e["parent"], len(names)) > pos[e["name"]]]
check(not late, f"every parent comes before its children (late: {late[:3]})")
targets = sorted(set(re.findall(r'fileinto :copy "([^"]*)"', sieve)))
check(sorted(tree["sieve_targets"]) == targets and len(targets) > 0, f"sieve_targets are the {len(targets)} sieve fileinto paths")
missing = sorted({c for t in targets for c in t.split("/")} - set(names))
check(not missing, f"every component of every sieve target is a declared mailbox (missing: {missing[:3]})")
check(tree["account"] == rules["account"], "the full tree goes to the sorter's account")
check(tree["renames"] == (rules.get("folder_renames") or {}).get("map", {}), f"renames are folder_renames.map ({len(tree['renames'])})")
print("\n".join(out))
PYT
)" || TREE_CHECK="FAIL|mailbox-tree checker crashed"
while IFS='|' read -r verdict msg; do
  [[ -z "$verdict" ]] && continue
  if [[ "$verdict" == OK ]]; then echo "ok: #2214 $msg"; else echo "FAIL: #2214 $msg" >&2; FAIL=1; fi
done <<< "$TREE_CHECK"

# The owner's rule, asserted against the data rather than a hardcoded list:
# a folder whose prefix class has a declared header must be nested under
# exactly that header. #2214 the declared tree spells the class in the CODE:
# a coded folder (first word 1A1, 2A3C-1, 4G___, ...) hangs under the folder
# whose code is the LONGEST proper prefix of its own among the declared codes (a root N0___ counts as
# N), so 4A1 sits under 4A___, 2A3C-1 under 2A3C___, 1A___ under 10___. The
# kept #2180 sender views (Fa .. Fz, live names by policy) sit under 4H___
# SENDER category. 92 Archive is the one coded mailbox outside the tree
# (decision 2). Derived from the codes actually present, so adding a 4I axis
# next year extends the check for free.
MISNESTED="$(jq -r '
  def code: (split(" ")[0] | sub("___$"; ""));
  def rootcode: (if test("^[0-9]0$") then .[0:1] else . end);
  (.folder_parents // {}) as $parents
  | (.root_folders // []) as $roots
  | ([$roots[] | select(startswith("40___"))][0]) as $meta
  | ([$parents | to_entries[] | select(.value == $meta and (.key | startswith("4H"))) | .key][0]) as $fhome
  | ( ((.folders // {}) | to_entries | map(.value))
      + ((.folder_groups // []) | map(.name))
      + ((.folder_groups // []) | map((.children // {}) | to_entries | map(.value)) | flatten)
      + (((.filters.views) // []) | map(select(.internal | not) | .folder))
      + ((.sender_tags.groups // []) | map(.name)) + ((.sender_tags.fallback // {}) | [.name // empty])
      + ($parents | keys) | unique ) as $all
  | ([$all[], $roots[] | select(test("^[0-9][0-9A-Z]")) | code | rootcode] | unique) as $codes
  | [ $all[]
      | . as $f
      | select(($roots | index($f)) == null)
      | if ($f | test("^[A-Z][a-z] ")) then select($parents[$f] != $fhome)
        elif ($f | test("^[0-9][0-9A-Z]")) then
          ($f | code) as $c
          | ([$codes[] | select(. as $p | ($c | startswith($p)) and $c != $p)] | max_by(length)) as $best
          | if $parents[$f] == null then select($f | test("^92 ") | not)
            else select(($parents[$f] | code | rootcode) != $best) end
        else empty end ]
  | unique | join(", ")
' "$RULES_JSON")"
assert "every coded folder nests under the header its code extends; the kept F sender views under 4H (misnested: ${MISNESTED:-none})" \
  test -z "$MISNESTED"

# The sorter's routing list is addressed by LEAF NAME (routing.rs looks each
# folder up in `name_to_id`, keyed by JMAP `mailbox.name`). A path there
# resolves to nothing, `routing_ids` comes back empty, and the backfill logs
# "no target folder exists yet" and re-routes nothing — with every container
# still reporting healthy. Sieve is the one that wants paths.
ROUTING_PATHS="$(jq -r '
  ( ((.folders // {}) | to_entries | map(.value))
    + ((.folder_groups // []) | map((.children // {}) | to_entries | map(.value)) | flatten) ) as $leaves
  | [ (.routing // [])[] | .folder
      | select((. | contains("/")) or (. as $f | $leaves | index($f) | not)) ]
  | unique | join(", ")
' "$RULES_JSON")"
assert "every routing folder is a declared leaf name, not a path (bad: ${ROUTING_PATHS:-none})" \
  test -z "$ROUTING_PATHS"

# Nesting must never rename. The Rust sorter's `name_to_id` and the app both
# address mailboxes by leaf name, so two DISTINCT mailboxes sharing one leaf
# name make the lookup ambiguous and one of them silently wins.
#
# A view may deliberately point at a routing folder -- `junkMirror` aims the Ec
# view at `93 Junk` so the additive view engine and the exclusive route engine
# report the same set -- so views are counted only where they name a mailbox no
# routing folder already declares. Everything else must be pairwise distinct.
# #2214: several routing keys of ONE group may name one folder on purpose: that is a declared MERGE (the
# three VPS keys and the c3_infra slug all file into 2A3C-1), one mailbox, so a group's children count once.
DUP_LEAVES="$(jq -r '
  ((.folders // {}) | to_entries | map(.value)) as $routing
  | ( $routing
      + ((.folder_groups // []) | map(.name))
      + ((.folder_groups // []) | map((.children // {}) | to_entries | map(.value) | unique) | flatten)
      + (.folders_ui // []) + ((.filters.section_headers) // [])
      + (((.filters.views) // []) | map(.folder)
         | map(select(. as $v | $routing | index($v) | not))) )
  | group_by(.) | map(select(length > 1) | .[0]) | unique | join(", ")
' "$RULES_JSON")"
assert "no two managed mailboxes share a leaf name (dupes: ${DUP_LEAVES:-none})" \
  test -z "$DUP_LEAVES"

# ── Ticket #502: declared restructure, proven against the TREE not just names
#
# The vacuity trap the ticket itself calls out: "folder X exists" passes on a
# flat tree with a merely-prefixed name. Every check below reads
# folder_parents (the REAL resolved tree, walked to root) rather than
# string-matching a display name, and the de-dup check diffs actual predicate
# VALUES rather than trusting a comment that says they were removed.

assert "10 _ ADMIN and 20 _ INFORMS stay retired (#2180 owner order): not declared, and every folder under them is merged by folder_renames into 10 Me / 20 Work, now composed onto their #2214 names 2A1 Me / 2A2 Work, never dropped" \
  test "$(jq -r '.folders.proj_me as $me | .folders.proj_work as $work
    | ($me | startswith("2A1___ ")) and ($work | startswith("2A2 "))
    and (.folders_ui | index("10 _ ADMIN") == null) and (.folders_ui | index("20 _ INFORMS") == null)
    and (.folder_renames.map["11    🛡️ Admin"] == $me) and (.folder_renames.map["12    💰 Finance"] == $me)
    and (.folder_renames.map["22    📰 Social & General"] == $me) and (.folder_renames.map["23    🧻 Government"] == $me)
    and (.folder_renames.map["10    👤 Me"] == $me)
    and (.folder_renames.map["21    💼 Career & Network"] == $work) and (.folder_renames.map["20    💼 Work"] == $work)' "$GENERAL")" = true

assert "'house' (24 House) is retired from the numeric folders map, not left as a second copy of Fl" \
  test "$(jq '.folders | has("house")' "$GENERAL")" = false

DEDUP_OVERLAP="$(jq -rn --slurpfile r "$RULES_JSON" '
  ($r[0].filters.views | map(select(.folder | startswith("Fi")))[0].predicate.values // []) as $fi
  | ($r[0].filters.views | map(select(.folder | startswith("Fl")))[0].predicate.values // []) as $fl
  | ($fi + $fl | group_by(.) | map(select(length > 1) | .[0]))
  | join(", ")
')"
assert "Fl House and Fi Utilities share no domain (de-dup actually removed the duplicate: ${DEDUP_OVERLAP:-none overlap})" \
  test -z "$DEDUP_OVERLAP"

FL_PARENT="$(jq -r '
  (.filters.views[] | select(.folder | startswith("Fl")) | .folder) as $fl
  | .folder_parents[$fl] // "MISSING"
' "$RULES_JSON")"
assert "Fl House's resolved PARENT (folder_parents, not its name) is the 4H SENDER category header that keeps the F0 views (#2214; got: $FL_PARENT)" \
  test "$FL_PARENT" = "4H___ 📇 SENDER category"

# #2180: 01_Alerts / 01_No-Alerts are retired as folders; the inbox axis became the content tags (axis "content").
# Alerts is the SAME predicate the old 01_Alerts held (predicates.inbox_alerts), and the six content views must
# tile the inbox: every message in exactly ONE of Questions / Waiting on Me / Done / Alerts / Informs / Others.
ALERTS_SAME="$(jq -n --slurpfile r "$RULES_JSON" '
  ($r[0].filters.views | map(select(.folder | startswith("2B2 ")))[0].predicate // "MISSING" | tojson) as $a
  | ($a | contains("wg-gesucht.de")) and ($a | contains("immobilienscout24.de")) and ($a | contains("Run failed:")) and ($a | contains("github.com"))
')"
assert "2B2 Alerts (was IIa) holds exactly the predicate the old 01_Alerts held (inbox_alerts), nothing dropped" \
  test "$ALERTS_SAME" = true

assert "01_Alerts and 01_No-Alerts are no longer declared views, and are renamed onto 2B2 Alerts / 3A1 Questions (were II Alerts / I Questions) so their mails stay" \
  test "$(jq -r '([.filters.views[].folder] | index("01_Alerts") == null and index("01_No-Alerts") == null)
    and (.folder_renames.map["01_Alerts"] | startswith("2B2 ")) and (.folder_renames.map["01_No-Alerts"] | startswith("3A1 "))
    and (.folder_renames.map["IIa 🚨 Alerts"] == .folder_renames.map["01_Alerts"]) and (.folder_renames.map["Ia ❓ Questions"] == .folder_renames.map["01_No-Alerts"])' "$GENERAL")" = true

# Feed fixture messages through the derived view predicates with the sorter's own semantics (crate/src/filters.rs
# email_matches: header_contains = case-insensitive substring, from_domain = exact lowercase, from_domain_suffix =
# ends_with, has_flag = keyword set). Every fixture must hit exactly ONE content view (the right one) and exactly
# ONE F0 sender folder -- a message filed into two, or none, is the failure.
VIEW_LANDINGS="$(node --input-type=module -e '
import fs from "node:fs";
const views = JSON.parse(fs.readFileSync(process.argv[1], "utf8")).filters.views;
const ev = (p, m) => {
  if ("any_of" in p) return p.any_of.some((c) => ev(c, m));
  if ("all_of" in p) return p.all_of.every((c) => ev(c, m));
  if ("not" in p) return !ev(p.not, m);
  const d = m.from.split("@")[1].toLowerCase();
  if (p.type === "from_domain") return p.values.some((v) => d === v.toLowerCase());
  if (p.type === "from_domain_suffix") return p.values.some((v) => d.endsWith(v.toLowerCase()));
  if (p.type === "has_flag") return (m.flags ?? []).includes(p.flag);
  if (p.type === "header_contains") { const h = (m.headers[p.header] ?? null); return h !== null && p.values.some((v) => h.toLowerCase().includes(v.toLowerCase())); }
  return false;
};
// #2214 the content tags under their declared codes (were IIa, Ia, Ib, Ic, IIb, IIIa, IIc, IIIb).
const A = "2B2", Q = "3A1", W = "3A2", D = "3A3", I = "2B3", O = "2BZ", N = "2B1", AD = "2C1";
const fx = [
  ["wg-gesucht",   "content", A, { from: "x@wg-gesucht.de", headers: { Subject: "Neue Anzeige" } }],
  ["immoscout24",  "content", A, { from: "x@nachrichten.immobilienscout24.de", headers: { Subject: "Suchauftrag" } }],
  ["ci-failure",   "content", A, { from: "notifications@github.com", headers: { Subject: "[o/r] Run failed: ci - main" } }],
  ["github-pr",    "content", I, { from: "notifications@github.com", headers: { Subject: "[o/r] PR opened" } }],
  ["friend-q",     "content", Q, { from: "friend@example.org", headers: { Subject: "can you send the file?" } }],
  ["friend-hi",    "content", O, { from: "friend@example.org", headers: { Subject: "hi" } }],
  ["starred",      "content", W, { from: "friend@example.org", headers: { Subject: "hi" }, flags: ["$flagged"] }],
  ["asks-reply",   "content", W, { from: "boss@example.org", headers: { Subject: "Action required: sign the contract" } }],
  ["answered",     "content", D, { from: "friend@example.org", headers: { Subject: "can you send the file?" }, flags: ["$answered"] }],
  ["newsletter-q", "content", N, { from: "news@shop.example", headers: { Subject: "Ready for summer?", "List-Unsubscribe": "<https://x>" } }],
  ["ad-sale",      "content", AD, { from: "promo@shop.example", headers: { Subject: "Flash sale: 50% off", "List-Unsubscribe": "<https://x>" } }],
  ["digest",       "content", N, { from: "hello@mag.example", headers: { Subject: "Weekly digest" } }],
  ["receipt",      "content", I, { from: "billing@shop.example", headers: { Subject: "Your receipt" } }],
  ["linkedin",     "sender", null, { from: "x@linkedin.com", headers: { Subject: "new message" } }],
  ["travel-sale",  "sender", null, { from: "x@booking.com", headers: { Subject: "Flash sale" } }],
];
const out = [];
for (const [name, axis, want, m] of fx) {
  for (const [c, f, lead] of [["crm-lead", "x@client.example", "Quote request for a website"], ["crm-prop", "x@client.example", "Our proposal attached"], ["crm-neg", "x@client.example", "Revised terms for the contract"], ["crm-closed", "x@client.example", "Contract signed"], ["crm-none", "x@client.example", "lunch?"]])
    if (name === "friend-hi" && true) {
      const hits = views.filter((v) => v.axis === "crm" && ev(v.predicate, { from: f, headers: { Subject: lead } })).map((v) => v.folder.slice(0, 3));
      const want = { "crm-lead": ["3B1"], "crm-prop": ["3B2"], "crm-neg": ["3B3"], "crm-closed": ["3B4"], "crm-none": [] }[c];
      if (hits.join() !== want.join()) out.push(`${c}=[${hits.join("|")}]`);
    }
  for (const ax of ["content", "sender"]) {
    const hits = views.filter((v) => v.axis === ax && ev(v.predicate, m)).map((v) => v.folder);
    const ok = hits.length === 1 && (ax !== axis || want === null || hits[0].startsWith(want + " "));
    if (!ok) out.push(`${name}/${ax}=[${hits.join("|")}]`);
  }
}
console.log(out.join(" "));
' "$RULES_JSON")"
assert "each fixture lands in exactly one content tag (the right one, fallback 2BZ Others) and exactly one kept F sender view (bad: ${VIEW_LANDINGS:-none})" \
  test -z "$VIEW_LANDINGS"

# #2180 sender tags: the declared mapping is complete and refuses a dangling reference. #2214: the categories
# carry the declared codes (1A1 .. 1C4, fallback 1Z9 Unknown, was zz); they still borrow the kept F views.
assert "sender_tags: every category borrows a declared (kept F) view, codes are unique, an unknown sender has a fallback group (1Z9, was zz)" \
  test "$(jq -r '. as $r | ($r.sender_tags.groups + [$r.sender_tags.fallback]) as $g
    | ($g | map(.code) | (length == (unique | length)))
      and ($r.sender_tags.fallback.code == "1Z9")
      and ([$g[] | .from_views[]] | all(. as $v | $r.filters.views | map(.folder) | index($v) != null))
      and ($r.sender_tags.groups | length) >= 10
      and ([$g[] | select((.from_views | length) == 0 and . != $r.sender_tags.fallback)] | map(.code)) == ["1C4"]
      and ([$g[] | .name | test("^1[A-Z][0-9] ")] | all)
      and ([$g[] | .name[0:3] == .code] | all)' "$RULES_JSON")" = true

assert "sender_tags: each category folder hangs off its 1A/1B/1C/1Z header, and those off the 10___ SENDER section title (resolved tree)" \
  test "$(jq -r '. as $r | ($r.sender_tags.groups + [$r.sender_tags.fallback]) as $g
    | ($r.sender_tags.section == "10___ 📇 SENDER")
      and ([$g[] | . as $x | ($r.folder_parents[$x.name] // "") as $h | ($h | startswith($x.code[0:2] + "___ ")) and $r.folder_parents[$h] == $r.sender_tags.section] | all)' "$RULES_JSON")" = true

# #2180 the families and their section-title folders, resolved in the real tree; #2214 under their declared
# codes: PROJ (00___) is 2A Proj under 20___ PROJ, ACTIONS (I___) 3A, INFOS (II___) 2B Info, OTHERS (III___) 2BZ
# Others in 2B plus 2C Bulk (Ads, Spam), CRM (IV___) 3B, all under the 20___ PROJ and 30___ PIPES roots.
FAMILY_TREE="$(jq -r '
  .folder_parents as $p
  | { "20___ 📁 PROJ": ["2A___ 🗂️ Proj","2B___ ℹ️ Info","2C___ 📦 Bulk"],
      "30___ 🔀 PIPES": ["3A___ ⚡ Actions","3B___ 🤝 CRM","3C___ ⭐ Priority"],
      "2A___ 🗂️ Proj": ["2A1___ 👤 Me (Cloud Me)","2A2 💼 Work","2A3___ ☁️ C3","2AZ 📁 Others"],
      "3A___ ⚡ Actions": ["3A1 💬 Questions","3A2 🕒 Waiting","3A3 ✅ Done"],
      "2B___ ℹ️ Info": ["2B1 📰 Newsletters","2B2 🔔 Alerts","2B3 ℹ️ Informs","2BZ 📁 Others"],
      "2C___ 📦 Bulk": ["2C1 🏷️ Ads","2C2 ❕ Spam"],
      "3B___ 🤝 CRM": ["3B1 📈 Lead","3B2 📨 Proposed","3B3 ↔️ Neg","3B4 🏆 Closed"] } as $want
  | [ $want | to_entries[] | .key as $k | .value[] | select($p[.] != $k) | "\(.) not under \($k)" ] | join("; ")
' "$RULES_JSON")"
assert "the PROJ / ACTIONS / INFOS / OTHERS / CRM families are nested under their section titles (bad: ${FAMILY_TREE:-none})" \
  test -z "$FAMILY_TREE"

# #2214: META is the 40___ META root with its eight axis headers 4A..4H; A0..D0 and G0 are renamed onto 4A..4D
# and 4G, E0 PRIORITY onto 3C Priority under PIPES, the F0 sender views KEPT under 4H. No field lost: at least the
# 51 META views of the declared tree, and every A0..G0 header has a home.
assert "META kept: 40___ META title nesting its 8 axis headers 4A..4H, every A0..G0 header renamed onto its home, and every META view still declared (no field lost)" \
  test "$(jq -r '(.root_folders | index("40___ ⚙️ META") != null)
    and ([.folder_parents | to_entries[] | select(.value == "40___ ⚙️ META") | .key[0:2]] | sort) == ["4A","4B","4C","4D","4E","4F","4G","4H"]
    and ((.filters.section_headers // []) | index("4G___ 🗝️ LOGIN") != null)
    and ([.folder_renames.map["A0 📏 SIZE"], .folder_renames.map["B0 ⏱️ TIME"], .folder_renames.map["C0 📩 STATE"], .folder_renames.map["D0 📎 ATTACH"], .folder_renames.map["E0 ⭐ PRIORITY"], .folder_renames.map["G0 🔑 AUTH"]]
         == ["4A___ 📏 SIZE","4B___ ⏱️ TIME","4C___ 📩 STATE","4D___ 📎 ATTACH","3C___ ⭐ Priority","4G___ 🗝️ LOGIN"])
    and ([.filters.views[] | select(.axis | IN("size","size_kept","time","state","attach","relationship","authn","sender","auth"))] | length) >= 51' "$RULES_JSON")" = true

# #2180 parity: nothing a removed folder held can be dropped. Every removed folder is renamed or merged by
# folder_renames (in-place keeps its mail, a second old folder is MERGED into the first), and the sorter's own
# cleanup moves a stale folder's mail to Inbox before destroying it (mailboxes.rs), so the Inbox superset stays.
PARITY_GAPS="$(jq -r '
  [ "01_Alerts","01_No-Alerts","11    🛡️ Admin","12    💰 Finance","21    💼 Career & Network",
    "22    📰 Social & General","23    🧻 Government","40 _ C3","90 _ OTHERS" ] as $removed
  | . as $r | [ $removed[] | select(. as $f | $r.folder_renames.map | has($f) | not) ] | join(", ")
' "$GENERAL")"
assert "re-file parity: every removed folder is renamed/merged by the declared engine (unmapped: ${PARITY_GAPS:-none})" \
  test -z "$PARITY_GAPS"

assert "apply_mode is a known value (preview | apply)" \
  test "$(jq -r '.apply_mode | IN("preview","apply")' "$RULES_JSON")" = true

# '/' is the IMAP/Sieve hierarchy separator: a name carrying one is split into
# extra levels at delivery (41 CI/CD -> 41 CI > CD), which the sorter then
# reaps as stale every poll.
SLASH_NAMES="$(jq -r '
  [ (.folders // {} | to_entries | map(.value)[]),
    (.folder_groups // [] | .[] | .name, (.children // {} | to_entries | map(.value)[])),
    (.folders_ui // [])[], (.filters.section_headers // [])[], (.filters.views // [] | .[].folder) ]
  | map(select(contains("/"))) | unique | join(", ")
' "$RULES_JSON")"
assert "no declared folder name contains '/' (got: ${SLASH_NAMES:-none})" \
  test -z "$SLASH_NAMES"

assert "40 _ C3 and 30 C3 are renamed in place to 2A3 C3 (mails kept), nested under 2A Proj, and 30 _ CLOUD is still not a folder" \
  test "$(jq -r '(.folder_renames.map["40 _ C3"] == "2A3___ ☁️ C3") and (.folder_renames.map["30 ☁️ C3"] == "2A3___ ☁️ C3") and (.folder_children["2A___ 🗂️ Proj"] | index("2A3___ ☁️ C3") != null) and (.root_folders | index("2A3___ ☁️ C3") == null) and (.folders_ui | index("30 _ CLOUD") == null)' "$GENERAL")" = true

# #2214: the old CI & CD, Reports and VPS groups are renamed onto C3-STORES, C3-OBSV and C3-INFRA; with C3-BOT
# and C3-NETWORK the five 2A3 channel groups all resolve to the one real parent 2A3 C3.
C3_PARENTS="$(jq -r '
  [.folder_groups[] | select(.name | test("^2A3[B-F]___ ")) | .name] as $names
  | ($names | length) as $n
  | [$names[] as $g | .folder_parents[$g] // "MISSING"] | unique
  | if length == 1 and $n == 5 then .[0] else ("MISMATCH:" + (. | tostring)) end
' "$RULES_JSON")"
assert "C3-BOT, C3-INFRA (was VPS), C3-NETWORK, C3-OBSV (was Reports) and C3-STORES (was CI & CD), all five, resolve to one real parent, 2A3 C3 (got: $C3_PARENTS)" \
  test "$C3_PARENTS" = "2A3___ ☁️ C3" -a "$(jq -r '[.folder_renames.map["41    ⚙️ CI & CD"], .folder_renames.map["42    📊 Reports"], .folder_renames.map["43    ☁️ VPS"]] | join("|")' "$GENERAL")" = "2A3F___ 🗄️ C3-STORES|2A3E___ 📡 C3-OBSV|2A3C___ 🖥️ C3-INFRA"

assert "the stale 50 _ BURO, 60 _ MY-PM and 70 _ SOCIALS containers are no longer declared (retired 2026-11-14, were empty)" \
  test "$(jq -r '
    ["50 _ BURO","60 _ MY-PM","70 _ SOCIALS"] as $gone
    | ([.folders_ui[]] | map(. as $f | $gone | index($f)) | map(select(. != null)) | length == 0)
  ' "$GENERAL")" = true

assert "root_folders declares 40___ META (was A___ META) and the inbox views keep renames from their old names, composed onto 2B2 Alerts / 3A1 Questions" \
  test "$(jq -r '(.root_folders | index("40___ ⚙️ META") != null) and (.folder_renames.map["A.___"] == "40___ ⚙️ META") and (.folder_renames.map["A___ 🗂️ META"] == "40___ ⚙️ META") and (.folder_renames.map["01 Inbox - Alerts"] == .folder_renames.map["01_Alerts"]) and (.folder_renames.map["01 Inbox - noAlerts"] == .folder_renames.map["01_No-Alerts"]) and (.folder_renames.map["01_Alerts"] == "2B2 🔔 Alerts") and (.folder_renames.map["01_No-Alerts"] == "3A1 💬 Questions")' "$GENERAL")" = true

# ── Priority axis: the star, and the complement that must track it ─
# `Ea Important` and `Eb Normal` are hand-tiled -- Normal is NOT(Important)
# AND NOT(Junk) -- and they used to be two pasted copies of one flag list.
# Adding a flag to Important alone would then put the message in BOTH
# folders. Nothing below restates a flag: the first check asks the DERIVED
# artifact whether the app's star keyword reaches the axis at all, the second
# asks the CANONICAL whether every tree Normal negates is verbatim another
# priority view's predicate. Break either copy and this fails.

STAR_VIEWS="$(jq -r --arg star '$flagged' '
  [ .filters.views[]
    | select(.axis == "priority")
    | select([.predicate | .. | objects | select(.type? == "has_flag") | .flag] | index($star))
    | .folder ]
  | join(", ")
' "$RULES_JSON")"
assert "the app's star keyword reaches the priority axis (views: ${STAR_VIEWS:-NONE})" \
  test -n "$STAR_VIEWS"

# #2214: Ea Important / Eb Normal are KEPT as 3C5 / 3C6 (axis priority_kept, beside the 3C1..3C4 partition,
# which tiles by `unless` and a fallback instead) and Ec Junk is 2C2 Spam (axis junk): the hand-tiled pair and
# the tree it negates are that family. The checks below hold it exactly as they held E0.
# Fail closed: no complement view found at all must abort, not pass quietly.
COMPLEMENT_N="$(jq '
  [ .filters.views[]
    | select(.axis | IN("priority", "priority_kept", "junk"))
    | select(.predicate | has("all_of") and ([.all_of[] | has("not")] | all)) ]
  | length
' "$GENERAL")"
assert "exactly one priority view is the NOT-of-the-others complement (3C6 Normal, was Eb; found: $COMPLEMENT_N)" \
  test "$COMPLEMENT_N" = 1

UNPAIRED="$(jq -r '
  [ .filters.views[] | select(.axis | IN("priority", "priority_kept", "junk")) ] as $p
  | ($p | map(select(.predicate | has("all_of") and ([.all_of[] | has("not")] | all)))[0]) as $c
  | [ $c.predicate.all_of[].not
      | . as $negated
      | select([ $p[] | select(.folder != $c.folder) | .predicate ] | index($negated) | not)
      | @json ]
  | join("; ")
' "$GENERAL")"
assert "every tree the complement view negates is verbatim another priority view (orphaned: ${UNPAIRED:-none})" \
  test -z "$UNPAIRED"

# ── End-to-end mail-filter.sh fixtures ────────────────────────────
# Runs the Maddy filter against each fixture case and asserts the
# emitted folder + flags match the declarative expectation.
MADDY_SRC="$HERE/../../../aa-sui_tools-maddy/src"
FILTER="$MADDY_SRC/mail-filter.sh"
FIXTURES="$HERE/fixtures/filter-cases.json"

if [[ -f "$FILTER" && -f "$FIXTURES" ]]; then
  CASES_N="$(jq '.cases | length' "$FIXTURES")"
  for i in $(seq 0 $((CASES_N - 1))); do
    label="$(jq -r ".cases[$i].label"    "$FIXTURES")"
    from="$(jq -r ".cases[$i].from"       "$FIXTURES")"
    subj="$(jq -r ".cases[$i].subject"    "$FIXTURES")"
    want_folder="$(jq -r ".cases[$i].expect_folder" "$FIXTURES")"
    want_flags_json="$(jq   -c ".cases[$i].expect_flags_include" "$FIXTURES")"

    extra_headers="$(jq -r ".cases[$i].extra_headers // empty" "$FIXTURES")"
    email="$(
      printf 'From: %s\nTo: me@diegonmarcos.com\nSubject: %s\n' "$from" "$subj"
      [[ -n "$extra_headers" ]] && printf '%s\n' "$extra_headers"
      printf '\nbody\n'
    )"
    out="$(printf '%s' "$email" | RULES_PATH="$TMP/maddy.json" "$FILTER" \
             me@diegonmarcos.com "$from" me@diegonmarcos.com "$subj" || true)"
    got_folder="$(printf '%s\n' "$out" | head -1)"
    got_flags_json="$(printf '%s\n' "$out" | tail -n +2 | jq -R . | jq -s .)"

    missing="$(jq --argjson w "$want_flags_json" --argjson g "$got_flags_json" \
      -n '[$w[] | select( . as $x | $g | index($x) | not )]')"
    missing_n="$(printf '%s' "$missing" | jq 'length')"

    if [[ "$got_folder" == "$want_folder" && "$missing_n" == "0" ]]; then
      echo "ok: filter: $label"
    else
      echo "FAIL: filter: $label" >&2
      echo "  want folder: $want_folder  got: $got_folder" >&2
      echo "  missing flags: $missing" >&2
      FAIL=1
    fi
  done
else
  echo "skip: mail-filter.sh end-to-end (filter or fixtures missing)"
fi

# ── #2214 the declared tree against the rules it replaces ─────────────
# M1 (staged): mail-rules-general.next.json is the CANDIDATE, never applied; the
# generator embeds it in the live asset as `preview_next` and the live sorter only
# logs its plan (PREVIEW-NEXT). M1b (applied): the tree IS mail-rules-general.json
# and the rules it replaced are kept verbatim as mail-rules-general.pre2214.json
# (rollback-2214.sh restores them); the live asset embeds no preview_next. In both
# states the same proof runs, previous rules -> tree: a complete, consistent tree
# that loses no folder and no rule, nothing retired, and a working rollback.
PRE_SRC="$CANON_DIR/mail-rules-general.pre2214.json"
if [[ -f "$TMP/stalwart-rules.pre2214.json" ]]; then
  M2214=applied
  PREV_JSON="$TMP/stalwart-rules.pre2214.json"; PREV_SRC="$PRE_SRC"
  NEXT_JSON="$TMP/stalwart-rules.json"; NEXT_SIEVE="$TMP/stalwart.sieve"; NEXT_SRC="$GENERAL"
elif [[ -f "$TMP/stalwart-rules.next.json" ]]; then
  M2214=candidate
  PREV_JSON="$TMP/stalwart-rules.json"; PREV_SRC="$GENERAL"
  NEXT_JSON="$TMP/stalwart-rules.next.json"; NEXT_SIEVE="$TMP/stalwart.next.sieve"; NEXT_SRC="$CANON_DIR/mail-rules-general.next.json"
else
  M2214=none
fi
if [[ "$M2214" != none ]]; then
  NEXT_STALE="$(jq -rn --slurpfile r "$NEXT_JSON" --rawfile sieve "$NEXT_SIEVE" '
    def fullpath($p; $n): if $p[$n] then fullpath($p; $p[$n]) + "/" + $n else $n end;
    $r[0].folder_parents as $p
    | [ $sieve | [scan("fileinto :copy \"([^\"]*)\"")] | flatten | unique | .[]
        | . as $t | ($t | split("/") | last) as $leaf
        | select(fullpath($p; $leaf) != $t) | "\($t) (should be: \(fullpath($p; $leaf)))" ] | join("; ")')"
  assert "#2214 $M2214: every sieve fileinto path matches the declared tree (stale: ${NEXT_STALE:-none})" \
    test -z "$NEXT_STALE"
  if [[ "$M2214" == candidate ]]; then
    assert "#2214 candidate: the live asset embeds exactly this candidate as preview_next" \
      test "$(jq -S .preview_next "$CANON_DIR/../dist/assets/mail-rules.json")" = "$(jq -S . "$NEXT_JSON")"
  else
    assert "#2214 applied: no candidate is staged any more (no .next.json, the live asset embeds no preview_next), and maddy links the kept previous rules, not a next file" \
      test ! -e "$CANON_DIR/mail-rules-general.next.json" -a ! -e "$CANON_DIR/../../user-comm_tools-maddy/src/mail-rules-general.next.json" \
        -a -L "$CANON_DIR/../../user-comm_tools-maddy/src/mail-rules-general.pre2214.json" \
        -a "$(jq 'has("preview_next")' "$CANON_DIR/../dist/assets/mail-rules.json")" = false
    assert "#2214 applied: the live rules are the declared tree in apply mode (four roots, folder_renames.rollback present)" \
      test "$(jq -r '.apply_mode == "apply" and (.root_folders | length) == 4 and ((.folder_renames.rollback // {}) | length) > 0' "$GENERAL")" = true
  fi

  CANDIDATE_OUT="$(python3 - "$PREV_JSON" "$NEXT_JSON" "$NEXT_SRC" "$PREV_SRC" "$NEXT_SIEVE" <<'PYC'
import json, sys
# live = the previous rules (derived), nxt = the declared tree (derived), src = its source, gen = the previous source
live, nxt, src, gen = (json.load(open(p)) for p in sys.argv[1:5])
out = []
def check(ok, msg): out.append(("OK|" if ok else "FAIL|") + msg)
SYSTEM = {"INBOX", "Sent", "Drafts", "Trash", "Junk", "Archive", "Sent Items", "Deleted Items", "Junk Mail", "Outbox", "Templates"}
def declared(r):
    d = set(r["folders"].values()) | set(r.get("folders_ui", [])) | set(r.get("root_folders", []))
    for g in r.get("folder_groups", []):
        d.add(g["name"]); d |= set(g["children"].values())
    for c, p in r.get("folder_parents", {}).items():
        d.add(c); d.add(p)
    d |= set(r["filters"].get("section_headers", []))
    d |= {v["folder"] for v in r["filters"]["views"] if not v.get("internal")}
    st = r.get("sender_tags", {})
    d |= {g["name"] for g in st.get("groups", [])} | ({st["fallback"]["name"]} if st.get("fallback") else set())
    return d
L, N = declared(live), declared(nxt)
ren, ret = nxt["folder_renames"]["map"], nxt["folder_renames"].get("retired", {})

# every live folder: exactly one fate
fate = {}
for n in sorted(L - SYSTEM):
    f = [k for k, hit in (("renamed", n in ren), ("retired", n in ret), ("kept", n in N and n not in ren)) if hit]
    fate[n] = f
none = [n for n, f in fate.items() if not f]
many = [n + "=" + "+".join(f) for n, f in fate.items() if len(f) > 1]
check(not none and not many, "every live folder has exactly one fate: renamed/merged, kept or retired (%d folders; none: %s; several: %s)" % (len(fate), none or "-", many or "-"))
bad_t = sorted({t for t in ren.values() if t not in N and t not in SYSTEM})
check(not bad_t, "every rename target is a declared candidate folder (bad: %s)" % (bad_t or "-"))
check(not [n for n in ret if n in N], "nothing retired is still declared")
check(not [n for n in N if "/" in n], "no candidate folder name contains '/'")

# the four roots (plus 92 Archive, a system mailbox outside the tree)
par = nxt["folder_parents"]
roots = set(nxt["root_folders"])
def root_of(n, seen=()):
    return root_of(par[n], seen + (n,)) if n in par and n not in seen else n
stray = sorted(n for n in N if root_of(n) not in roots and n != nxt["folders"]["archive"])
check(roots == {"10___ 📇 SENDER", "20___ 📁 PROJ", "30___ 🔀 PIPES", "40___ ⚙️ META"} and not stray,
      "the tree has the four declared roots and every folder hangs from one (archive excepted; stray: %s)" % (stray or "-"))
check(nxt["folders"]["archive"] not in par, "92 Archive stays a ROOT system mailbox outside the tree (decision 2)")

# every materialized view has an EXPLICIT parent in the source tree (no prefix fallback)
kids = {k for v in src["folder_children"].values() for k in v}
noexp = [v["folder"] for v in nxt["filters"]["views"] if not v.get("internal") and v["folder"] not in kids]
check(not noexp, "every candidate view is placed by folder_children, not by the prefix rule (missing: %s)" % (noexp or "-"))

# size: four half-open buckets tiling [0, inf)
def hit(p, s):
    t = p["type"]
    return s >= p["bytes"] if t == "size_min" else s < p["bytes"] if t == "size_max" else p["min"] <= s < p["max"]
size = [v for v in nxt["filters"]["views"] if v.get("axis") == "size"]
bounds = {b for v in size for k in ("bytes", "min", "max") if k in v["predicate"] for b in [v["predicate"][k]]}
probes = sorted({0, 1 << 31} | {b + d for b in bounds for d in (-1, 0, 1)})
badp = [s for s in probes if sum(hit(v["predicate"], s) for v in size) != 1]
check(len(size) == 4 and not badp and nxt["filters"].get("partition_axis") == "size",
      "4A SIZE is a strict partition of four buckets (bad sizes: %s)" % (badp or "-"))

# views out of scope, routing folders in scope
import re
src_re = re.compile(nxt["filters"]["source_folder_regex"])
inscope = lambda n: bool(src_re.search(n)) or (n in par and bool(src_re.search(par[n])))
routing = set(nxt["folders"].values()) | {c for g in nxt["folder_groups"] for c in g["children"].values()}
views = {v["folder"] for v in nxt["filters"]["views"] if not v.get("internal")}
check(not [v for v in views - routing if inscope(v)], "no view folder is in the view source scope (a view never feeds itself)")
check(not [r for r in routing if not inscope(r)], "every routing folder is in the view source scope")

# nothing lost from the live views: content/crm chains and the F0 sender views keep their predicates
lv = {v["folder"]: v for v in live["filters"]["views"]}
nv = {v["folder"]: v for v in nxt["filters"]["views"]}
lost = []
for old, v in lv.items():
    if v.get("axis") in ("content", "crm"):
        new = ren.get(old)
        if new not in nv or nv[new]["predicate"] != v["predicate"]:
            lost.append(old)
    if v.get("axis") == "sender":
        if old not in nv or nv[old].get("internal") or nv[old]["predicate"] != v["predicate"] or par.get(old) != "4H___ 📇 SENDER category":
            lost.append(old)
check(not lost, "content and CRM views keep their exact predicates; the F0 sender views are KEPT, same name and predicate, under 4H SENDER category (changed: %s)" % (lost or "-"))
auth_ok = all(nv.get(ren.get(o), {}).get("predicate") == lv[o]["predicate"] for o in ("Ga    🔑 Code", "Gb    🔗 Link to auth", "Gc    ⚪ No Auth"))
check(auth_ok and par.get("4G1 🔑 Code") == "4G___ 🗝️ LOGIN", "the live G0 AUTH axis is kept as 4G under META with the same pattern-derived predicates (decision 3)")

# the priority axis and 2C2 Spam are one partition: every 3C view excludes exactly the Spam view
spam = nxt["folders"]["junk"]
sp = nv[spam]["predicate"] if spam in nv else None
p3c = [v for v in nxt["filters"]["views"] if v["folder"].startswith("3C") and v.get("axis") == "priority"]
okp = sp is not None and len(p3c) == 4 and all(v.get("unless") == {"any_of": [sp]} for v in p3c)
check(okp, "3C1..3C4 each exclude exactly the 2C2 Spam view (junk leaves the priority axis)")

# sender groups: the live match order and claims, declared names, decision 1
lg, ng = live["sender_tags"]["groups"], nxt["sender_tags"]["groups"]
same = len(ng) == len(lg) + 1 and all(a["from_views"] == b["from_views"] and a["domains"] == b["domains"] for a, b in zip(lg, ng))
check(same, "sender groups keep the live match order and claims (1C4 Own Domains appended)")
byview = {g["from_views"][0]: g["name"] for g in ng if g["from_views"]}
check(byview.get("Fd    💼 Work & Professional") == "1C3 💼 B2B & Agencies" and byview.get("Fg    📰 Subscriptions & Newsletters") == "1B4 📰 Media & Publishing",
      "decision 1: Work & Professional -> 1C3 B2B & Agencies, Subscriptions & Newsletters -> 1B4 Media & Publishing")
own = [g for g in ng if g["code"] == "1C4"]
check(len(own) == 1 and own[0].get("predicate", {}).get("any_of") and own[0]["predicate"]["any_of"][0].get("any_of"),
      "1C4 Own Domains claims through own_domains, resolved from the profile overlay (non-empty)")
check(nxt["sender_tags"]["fallback"]["name"] == "1Z9 🗣️ Unknown" and all(par.get(g["name"], "").startswith("1") and par[g["name"]].endswith(tuple(["Services", "Media", "Corporate", "Unknown"])) for g in ng + [nxt["sender_tags"]["fallback"]]),
      "every sender category hangs from its 1A/1B/1C/1Z header")

# 2A3 C3: one tier 0 subject-tag route per #2215 channel slug
slugs = [r for r in gen.get("rules", []) if r["id"].startswith("route.c3.slug.")]
srules = [r for r in src.get("rules", []) if r["id"].startswith("route.c3.slug.")]
want = {"[c3-bot-%d-%s]" % (i, n) for i, n in enumerate(["approvals", "questions", "summary", "running", "waiting", "done"], 1)} | {"[c3-infra]", "[c3-network]", "[c3-obsv-analytics]", "[c3-obsv-sec]", "[c3-obsv-engines]", "[c3-obsv-alerts]", "[c3-stores-1-src]", "[c3-stores-2-build]", "[c3-stores-3-deploy]", "[c3-stores-4-run]"}
got = {r["when"]["values"][0] for r in srules if r["when"].get("type") == "subject_contains" and len(r["when"]["values"]) == 1}
nsieve = open(sys.argv[5]).read()
in_sieve = all(('header :contains "Subject" "%s"' % w) in nsieve for w in want)
check(got == want and in_sieve and not slugs, "every #2215 channel slug has one tier 0 subject-tag route into its 2A3 folder, filed by Sieve (missing: %s)" % (sorted(want - got) or "-"))
# The backfill (sorter routing) must not gain a target the live backfill lacks: such a folder would be
# stripped of the mail Sieve filed there by rules the backfill cannot evaluate (2A3F-2 Build, 29,527 CI mails).
live_rt = {ren.get(r["folder"], r["folder"]) for r in live["routing"]}
new_rt = sorted({r["folder"] for r in nxt["routing"]} - live_rt)
check(not new_rt, "the candidate's backfill routes into exactly the live backfill folders, renamed (new: %s)" % (new_rt or "-"))
# M2: the ML decision keywords ($c3<axis>_<code>) and their precedence inputs
import re as _re
kv = [v for v in nxt["filters"]["views"] if v.get("keyword")]
code = lambda n: n.split(" ", 1)[0].replace("___", "").lower()
badk = [v["folder"] for v in kv if not _re.fullmatch(r"\$c3[pacr]_[0-9a-z]+", v["keyword"]) or v["keyword"].split("_", 1)[1] != code(v["folder"])]
check(len(kv) == 16 and not badk, "M2: 2B/2C/3A/3B/3C views carry their $c3<axis>_<code> decision keyword (bad: %s)" % (badk or "-"))
fb = sorted(v["folder"] for v in nxt["filters"]["views"] if v.get("fallback"))
check(fb == ["2BZ 📁 Others", "3C3 ➖ P3 Normal"], "M2: one fallback per exclusive keyword axis (content 2BZ, priority 3C3)")
check(not [v["folder"] for v in nxt["filters"]["views"] if v.get("internal") and v.get("keyword")] and not [v for v in nxt["filters"]["views"] if v["folder"][:1] == "4" and v.get("keyword")],
      "M2: META views stay tier 0 only (no keyword)")
rk = nxt.get("routing_keywords", [])
check(len(rk) == 15 and all(r["keyword"] == "$c3p_" + code(r["folder"]) and root_of(r["folder"]) == "20___ 📁 PROJ" and r["folder"].startswith("2A") for r in rk),
      "M2: 15 PROJ routing folders are keyword-addressable ($c3p_<code>), all under 2A")
check(nxt["sender_tags"].get("keyword_prefix") == "$c3s_", "M2: sender categories take $c3s_<code> decisions")
check("routing_keywords" not in live and not live["sender_tags"].get("keyword_prefix") and not [v for v in live["filters"]["views"] if v.get("keyword") or v.get("unless")],
      "M2: the previous live rules carry no keyword input (filing by keyword starts with the declared tree, M1b)")
# Nothing is retired (Fable 2026-12-22): an old folder is mapped only onto an EQUAL set (identical predicate,
# or a routing folder renamed / merged), otherwise KEPT as an extra node with its live predicate.
check(not ret and not nxt["folder_renames"].get("homes"), "0 retired: every live folder is renamed, merged or kept")
kept = {"Ac    📏 Small (<1MB)": "4A5 📏 Under 1 MB", "Bd    ⏱️ Older than 7 days": "4B8 ⏳ Older than 7 days", "Cb    📩 Read": "4C6 📖 Read",
        "Da    📎 With attachments": "4D6 📎 With Attachments", "Db    📎 PDF": "4D7 📎 PDF", "Dc    📎 Docs": "4D8 📎 Docs",
        "Ea    ⭐ Important": "3C5 ⭐ Important", "Eb    📄 Normal": "3C6 📄 Normal"}
pred_eq = lambda o, n: lv[o]["predicate"] == nv[n]["predicate"]
check(all(ren.get(k) == v and pred_eq(k, v) for k, v in kept.items()), "Ac, Bd, Cb, Da, Db, Dc, Ea, Eb are KEPT as extra nodes with their live predicate")
same = {"Aa    📏 Large (≥10MB)": "4A4 🐘 Large (> 10 MB)", "Ab    📏 Medium (1–10MB)": "4A3 📦 Medium (1 – 10 MB)", "Ba    ⏱️ Last 24h": "4B1 ⚡ Today (24h)",
        "Bc    ⏱️ Last 7 days": "4B2 📅 This Week (7d)", "Ca    📩 Unread": "4C1 🔵 Unread", "Dd    📎 No attachments": "4D0 🚫 No Attachment", "Ec    🚫 Junk": "2C2 ❕ Spam"}
check(all(ren.get(k) == v and pred_eq(k, v) for k, v in same.items()), "the META views mapped onto declared folders have identical predicates (equal sets), Ec onto 2C2 Spam")
view_maps = [(o, n) for o, n in ren.items() if o in lv and n in nv]
check(all(pred_eq(o, n) for o, n in view_maps), "every live view renamed onto a candidate view has the identical predicate (bad: %s)" % ([o for o, n in view_maps if not pred_eq(o, n)] or "-"))
check(ren.get("90 📬 Others") == "2AZ 📁 Others", "the empty 90 Others header merges into 2AZ Others")
# Rollback (condition 2): the reverse renames bring every live folder back by name, or the restored live rules
# re-derive it (a view recomputed, a merged sibling re-filed by its own routing rule, an F0 view recreated).
rb = nxt["folder_renames"].get("rollback", {})
live_views = {v["folder"] for v in live["filters"]["views"]}
live_route = {r["folder"] for r in live["routing"]}
bad_rb = []
for L in sorted(set(declared(live)) - SYSTEM):
    f = ren.get(L, L)
    header_only = L in set(live["folder_parents"].values()) and L not in live_views and L not in live_route
    if rb.get(f, f) == L or L in live_views or L in live_route or header_only:
        continue
    bad_rb.append(L)
check(not bad_rb, "rollback: every live folder comes back by reverse rename or is re-derived by the restored rules (bad: %s)" % (bad_rb or "-"))
check(all(k in N for k in rb), "rollback: every reverse rename starts from a declared candidate folder")
print("\n".join(out))
PYC
)" || CANDIDATE_OUT="FAIL|candidate checker crashed"
  while IFS='|' read -r verdict msg; do
    [[ -z "$verdict" ]] && continue
    if [[ "$verdict" == OK ]]; then echo "ok: #2214 $M2214: $msg"; else echo "FAIL: #2214 $M2214: $msg" >&2; FAIL=1; fi
  done <<< "$CANDIDATE_OUT"
  # The one-command rollback itself, on copies: previous rules + the reverse map, nothing else changed.
  RB="$TMP/rollback"; mkdir -p "$RB"
  cp "$PREV_SRC" "$RB/mail-rules-general.pre2214.json"; cp "$NEXT_SRC" "$RB/mail-rules-general.json"
  rollback_ok() {
    bash "$CANON_DIR/rollback-2214.sh" --dir "$RB" --no-derive >/dev/null || return 1
    python3 - "$RB/mail-rules-general.json" "$PREV_SRC" "$NEXT_SRC" <<'PYR'
import json, sys
r, g, n = (json.load(open(p)) for p in sys.argv[1:4])
rev = n["folder_renames"]["rollback"]
m = r["folder_renames"]["map"]
assert all(m.get(k) == v for k, v in rev.items()), "reverse map not merged"
assert all(m.get(k) == v for k, v in g["folder_renames"]["map"].items()), "previous renames lost"
r2 = dict(r); r2["folder_renames"] = dict(r["folder_renames"]); r2["folder_renames"].pop("_doc_rollback_2214")
r2["folder_renames"]["map"] = {k: v for k, v in m.items() if k not in rev}
assert r2 == g, "rollback changed more than the rename map"
PYR
  }
  assert "#2214 rollback-2214.sh restores the previous rules plus the reverse renames, nothing else" rollback_ok
else
  echo "FAIL: #2214 neither the applied tree (mail-rules-general.pre2214.json) nor a staged candidate (mail-rules-general.next.json): the migration proof has nothing to run on" >&2; FAIL=1
fi

(( FAIL == 0 )) || exit 1
echo ""
echo "all mail-rules tests passed"
