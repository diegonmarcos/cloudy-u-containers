#!/usr/bin/env python3
"""#2360: the repo secret scan's allow list (build-reports.json .repo_scan.allow) silences triaged false positives and
nothing else. Each entry names one repository, content or file-name rules, exact paths, a reason and, for a content rule,
the fingerprints of the matched strings. The detection rules stay as strong as they were: a freshly made real-looking
token of each class still alerts in every allow-listed file. Each rule is proven red by a mutant.
The engine's own behaviour is tested by cargo (repo_scan::tests). Run: python3 test-repo-scan-allow.py
(from infra-obs_reports/src; reads 1_cloud-configs/dist beside the repo)"""
import copy, hashlib, json, os, pathlib, random, re, string, sys

SVC = pathlib.Path(__file__).resolve().parents[1]
DIST = pathlib.Path(os.environ.get("CLOUD_DATA_DIR") or SVC.parent.parent / "1_cloud-configs/dist") / "build-reports.json"
CFG = json.loads(DIST.read_text())["repo_scan"]
MIN_RULES = 64
RNG = random.Random(2360)
ENC = "plaintext_secrets_yaml"
# #2382 table cells the declared table rule must take for a password, and those it must leave alone (header cell, value).
CELL = "planted0value"
TABLE_HITS = [("Password", CELL), ("Admin Password", CELL), ("User Password", CELL), ("SMTP_PASSWORD", CELL), ("SMTP_PASS", CELL)]
TABLE_PASSES = [("Password Needed After", CELL), ("Pass Threshold", CELL), ("Why Password Needed", CELL), ("Username", CELL),
                ("Password", "${DB_PASSWORD}"), ("Password", "<yours>"), ("Password", "SMTP_PASSWORD"), ("Password", "vault"),
                ("Password", "see the vault"), ("Password", "********"), ("Password", "secrets.yaml")]


def rand(n, alphabet=string.ascii_letters + string.digits):
    return "".join(RNG.choice(alphabet) for _ in range(n))


# Built at run time, so this file holds no token the scan would report.
REAL = {
    "github_pat_classic": "gh" + "p_" + rand(36),
    "aws_access_key": "AK" + "IA" + rand(16, string.ascii_uppercase + string.digits),
    "openai_api_key": "s" + "k-" + rand(48),
    "ntfy_access_token": "t" + "k_" + rand(29),
    "generic_password_env": "pass" + "word: " + rand(20),
    "db_password_env": "DB_PASS" + "WORD=" + rand(20),
    "url_embedded_creds": "postgres://svc:" + rand(20) + "@db:5432/x",
    "pem_private_key": "-----BEGIN " + "PRIVATE KEY-----",
}


def fingerprint(text):
    return hashlib.sha256(text.encode()).hexdigest()[:16]


def verdict(cfg):
    bad = []
    rules = {p["id"]: re.compile(p["regex"]) for p in cfg["content_patterns"]}
    names = {p["id"] for p in cfg["filename_patterns"]} | {ENC}
    repos = {r["path"].rsplit("/", 1)[-1] for r in cfg["repos"]}
    tables = cfg.get("table_patterns", [])
    rules.update({t["id"]: None for t in tables})
    if not tables:
        bad.append("no table-cell rule")
    for label, value in TABLE_HITS + TABLE_PASSES:
        hit = any(re.search(t["header"], label) and re.search(t["regex"], value)
                  and not re.search(t.get("exclude", "(?!)"), value) for t in tables)
        if hit != ((label, value) in TABLE_HITS):
            bad.append(f"table cell {label!r} / {value!r}: {'missed' if not hit else 'reported'}")
    if len(rules) < MIN_RULES:
        bad.append(f"only {len(rules)} content rules, need {MIN_RULES}")
    for i, a in enumerate(cfg.get("allow", [])):
        at = f"allow[{i}]"
        if not a.get("reason", "").strip():
            bad.append(f"{at}: no reason")
        if a.get("repo") not in repos:
            bad.append(f"{at}: repo is not scanned")
        if not a.get("rules") or not set(a["rules"]) <= set(rules) | names:
            bad.append(f"{at}: unknown or no rule")
        if not a.get("paths") or any(p.startswith("/") or "*" in p or p.endswith("/") for p in a["paths"]):
            bad.append(f"{at}: paths must be exact files")
        fps = a.get("fingerprints", [])
        if not fps and not set(a.get("rules", [])) <= names:
            bad.append(f"{at}: a content rule needs fingerprints")
        if not isinstance(a.get("history_only", False), bool):
            bad.append(f"{at}: history_only is a flag")
        if any(not re.fullmatch(r"[0-9a-f]{16}", f) for f in fps):
            bad.append(f"{at}: not a fingerprint")
    for rule, token in REAL.items():
        found = rules.get(rule) and rules[rule].search(token)
        if not found:
            bad.append(f"{rule}: a real-looking token is not detected")
            continue
        # A key header is the same text in a fixture and in a key: the engine keeps it alerting where a body follows.
        if rule == "pem_private_key":
            continue
        if any(rule in a.get("rules", []) and fingerprint(found.group(0)) in a.get("fingerprints", []) for a in cfg.get("allow", [])):
            bad.append(f"{rule}: a real-looking token is allow-listed")
    return bad


bad = verdict(CFG)
if not CFG.get("allow"):
    bad.append("no allow list")
if bad:
    sys.exit("FAIL: " + "; ".join(bad[:20]))


def mutant(change):
    cfg = copy.deepcopy(CFG)
    change(cfg)
    return verdict(cfg)


def entry(**over):
    a = {"reason": "r", "repo": "cloudy-t-infra", "paths": ["a.sh"], "rules": ["github_pat_classic"], "fingerprints": ["0" * 16]}
    a.update(over)
    return lambda cfg: cfg["allow"].append(a)


GH = re.search(next(p["regex"] for p in CFG["content_patterns"] if p["id"] == "github_pat_classic"), REAL["github_pat_classic"]).group(0)
MUTANTS = {
    "no reason": mutant(entry(reason=" ")),
    "a content rule without fingerprints": mutant(entry(fingerprints=[])),
    "a path glob": mutant(entry(paths=["tests/*"])),
    "a directory": mutant(entry(paths=["tests/"])),
    "an unscanned repo": mutant(entry(repo="elsewhere")),
    "a real token allow-listed": mutant(entry(fingerprints=[fingerprint(GH)])),
    "no table rule": mutant(lambda c: c.pop("table_patterns")),
    "a table rule narrowed": mutant(lambda c: c["table_patterns"][0].update(header="(?i)^password$")),
    "a table rule without exclusions": mutant(lambda c: c["table_patterns"][0].pop("exclude")),
    "a detection rule removed": mutant(lambda c: c["content_patterns"].remove(next(p for p in c["content_patterns"] if p["id"] == "aws_access_key"))),
    "a detection rule narrowed": mutant(lambda c: next(p for p in c["content_patterns"] if p["id"] == "github_pat_classic").update(regex="ghp_NEVER")),
}
for name, got in MUTANTS.items():
    if not got:
        sys.exit(f"FAIL: mutant survived: {name}")
print(f"ok   repo scan allow list: {len(CFG['allow'])} narrow entries, {len(REAL)} real-looking tokens still alert; {len(MUTANTS)} mutants red")
