#!/usr/bin/env python3
"""#2197 guard: no DAG puts a secret into its command text through a dollar reference.

Dagu substitutes ${VAR} / $VAR references of its own process environment into the command text, and the shell then re-reads that text, so a secret
holding $, a quote, a backslash or a backtick arrives altered (health_mail-reconcile: HTTP 401 on every run while a hand run with the raw
environment variable succeeded). A secret is read inside the step with $(printenv NAME), which leaves no reference in the text for dagu to
substitute and whose result the shell does not re-read.

The secrets are the names compose.nix passes through to the steps (stepEnv) that look secret (PASSWORD, TOKEN, SECRET, PAT, BEARER, *_KEY).
#2222: no DAG may declare `- X: ${Y}` in env (a scheduled run hands the step the literal text). After `steps:` no non-comment line may contain $NAME or ${NAME} for any of them.
Run: python3 src/dags/test_dag-secret-text.py   (exit 0 = pass)"""
import glob, os, re, sys, tempfile
HERE = os.path.dirname(os.path.abspath(__file__))
SEC = re.compile(r"(PASSWORD|TOKEN|SECRET|PAT|BEARER|API_KEY|ACCESS_KEY|_KEY)$")
failures = []
def check(ok, msg):
    print(("ok:   " if ok else "FAIL: ") + msg)
    if not ok: failures.append(msg)

def passthrough():
    src = open(os.path.join(HERE, "..", "compose.nix")).read()
    return re.findall(r'"([A-Z][A-Z0-9_]*)"', src[src.index("stepEnv = ["):src.index("];", src.index("stepEnv = ["))])

SECRETS = {n for n in passthrough() if SEC.search(n)}

def self_refs(text):
    """env entries `- X: ${Y}`: a scheduled run resolves them without the container environment (#2222)."""
    out, inenv = [], False
    for i, l in enumerate(text.split("\n")):
        if re.match(r"^env:\s*$", l): inenv = True
        elif re.match(r"^[A-Za-z_]+:", l): inenv = False
        elif inenv and re.match(r'\s+-\s+[A-Z][A-Z0-9_]*:\s*"?\$\{[A-Z][A-Z0-9_]*\}', l): out.append(i + 1)
    return out

def secret_names(text):
    """The secrets a DAG reads: passed-through secret names it mentions."""
    return {n for n in SECRETS if re.search(r"\b%s\b" % n, text)}

def offenders(text):
    lines = text.split("\n")
    names = secret_names(text)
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
    text = open(f).read(); name = os.path.basename(f); n = len(secret_names(text)); total += n
    bad = offenders(text)
    check(not bad, "%s: %d secrets read, no dollar reference to them in the command text%s" % (name, n, "" if not bad else " (lines %s)" % bad[:4]))
    check(not self_refs(text), "%s: no env entry resolved from the container environment %s" % (name, self_refs(text)[:4] or ""))
    undeclared = sorted({v for v in re.findall(r"printenv ([A-Z][A-Z0-9_]*)", text) if SEC.search(v) and v not in SECRETS
                         and not re.search(r"^\s+-\s+%s:" % v, text, re.M)})
    check(not undeclared, "%s: every secret read with printenv is passed through (compose.nix stepEnv) %s" % (name, undeclared or ""))
check(total >= 10, "the guard saw the real secret reads (%d)" % total)
m1 = "env:\n  - A: b\nsteps:\n  - name: x\n    command: |\n      printf '%s' \"$STALWART_LOGIN_PASSWORD\" | cat\n"
m2 = "env:\n  - STALWART_LOGIN_PASSWORD: ${STALWART_LOGIN_PASSWORD}\nsteps:\n  - name: x\n    command: 'true'\n"
ok = "env:\n  - A: b\nsteps:\n  - name: x\n    command: |\n      # $STALWART_LOGIN_PASSWORD is only named in a comment\n      printenv STALWART_LOGIN_PASSWORD | cat\n"
check(bool(offenders(m1)) and bool(self_refs(m2)) and not offenders(ok) and not self_refs(ok),
      "mutation: a dollar reference to a secret and a self referencing env entry are caught, printenv and a comment are not")
print()
print("FAILED (%d)" % len(failures) if failures else "PASS")
sys.exit(1 if failures else 0)
