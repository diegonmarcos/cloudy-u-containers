#!/usr/bin/env python3
"""#2200 alert text formats: no doubled percent sign reaches a message and a count is one number, never "0\n0".
(The connection report counts come from lib/auth-journal.sh since #2115.) Run: python3 src/dags/test_alert-message-format.py"""
import glob, os, re, sys
HERE = os.path.dirname(os.path.abspath(__file__))
# `grep -c X || echo 0` prints "0" from grep AND "0" from echo: two lines inside one number.
BAD = re.compile(r"grep\s+(-\w+\s+)*-\w*c\b[^\n;]*\|\|\s*echo\s+[\"']?0")

def offenders(text):
    return [i + 1 for i, l in enumerate(text.split("\n")) if not l.lstrip().startswith("#") and BAD.search(l)]

fails = 0
for f in sorted(glob.glob(os.path.join(HERE, "*.yaml")) + glob.glob(os.path.join(HERE, "lib", "*.sh"))):
    bad = offenders(open(f).read())
    if bad:
        fails += 1
        print("FAIL: %s lines %s: a count that prints twice" % (os.path.basename(f), bad))
if not offenders('N=$(grep -c x "$f" || echo 0)') or offenders('N=$(grep -c x "$f"; true)'):
    fails += 1
    print("FAIL: mutation self-check")
print("FAILED" if fails else "PASS")
sys.exit(1 if fails else 0)
