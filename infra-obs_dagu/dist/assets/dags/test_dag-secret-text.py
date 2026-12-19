#!/usr/bin/env python3
"""#2197 guard: no DAG puts a secret into its command text through a dollar reference.

Dagu substitutes ${VAR} / $VAR references of its own process environment into the command text, and the shell then re-reads that text, so a secret
holding $, a quote, a backslash or a backtick arrives altered (health_mail-reconcile: HTTP 401 on every run while a hand run with the raw
environment variable succeeded). A secret is read inside the step with $(printenv NAME), which leaves no reference in the text for dagu to
substitute and whose result the shell does not re-read.

The secrets of a DAG are its pass-through env entries whose name looks secret (PASSWORD, TOKEN, SECRET, PAT, BEARER, *_KEY): `- NAME: ${NAME}` or
`- NAME: ${OTHER}`. After `steps:` no non-comment line may contain $NAME or ${NAME} for any of them.
Run: python3 src/dags/test_dag-secret-text.py   (exit 0 = pass)"""
import glob, os, re, sys, tempfile
HERE = os.path.dirname(os.path.abspath(__file__))
SEC = re.compile(r"(PASSWORD|TOKEN|SECRET|PAT|BEARER|API_KEY|ACCESS_KEY|_KEY)$")
failures = []
def check(ok, msg):
    print(("ok:   " if ok else "FAIL: ") + msg)
    if not ok: failures.append(msg)

def secret_names(lines):
    names = set()
    for l in lines:
        m = re.match(r"\s*-\s+([A-Z][A-Z0-9_]*):\s*\$\{([A-Z][A-Z0-9_]*)\}\s*$", l)
        if m:
            names |= {n for n in m.groups() if SEC.search(n)}
    return names

def offenders(text):
    lines = text.split("\n")
    names = secret_names(lines)
    steps = next((i for i, l in enumerate(lines) if l.startswith("steps:")), None)
    if steps is None or not names: return []
    out = []
    for i in range(steps, len(lines)):
        l = lines[i]
        if l.lstrip().startswith("#"): continue
        for n in sorted(names):
            if re.search(r"\$\{?%s\b" % n, l): out.append((i + 1, n))
    return out

total = 0
for f in sorted(glob.glob(os.path.join(HERE, "*.yaml"))):
    text = open(f).read(); n = len(secret_names(text.split("\n"))); total += n
    bad = offenders(text)
    check(not bad, "%s: %d secret pass-through env entries, no dollar reference to them in the command text%s" % (os.path.basename(f), n, "" if not bad else " (lines %s)" % bad[:4]))
check(total >= 10, "the guard saw the real secret entries (%d)" % total)
m1 = "env:\n  - STALWART_LOGIN_PASSWORD: ${STALWART_LOGIN_PASSWORD}\nsteps:\n  - name: x\n    command: |\n      printf '%s' \"$STALWART_LOGIN_PASSWORD\" | cat\n"
m2 = "env:\n  - GHA_API_TOKEN: ${GITHUB_TOKEN}\nsteps:\n  - name: x\n    command: curl -H \"Authorization: Bearer ${GHA_API_TOKEN}\" u\n"
ok = "env:\n  - STALWART_LOGIN_PASSWORD: ${STALWART_LOGIN_PASSWORD}\nsteps:\n  - name: x\n    command: |\n      # $STALWART_LOGIN_PASSWORD is only named in a comment\n      printenv STALWART_LOGIN_PASSWORD | cat\n"
check(bool(offenders(m1)) and bool(offenders(m2)) and not offenders(ok), "mutation: a dollar reference to a secret is caught ($NAME and ${NAME}, also through a renamed entry), printenv and a comment are not")
print()
print("FAILED (%d)" % len(failures) if failures else "PASS")
sys.exit(1 if failures else 0)
