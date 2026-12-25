#!/usr/bin/env python3
"""#2225: the git-drive backup must survive a dagu redeploy (transient unit on the host) and keep its exit code."""
import os, subprocess, sys, tempfile

here = os.path.dirname(os.path.abspath(__file__))
raw = open(os.path.join(here, "ops_git-drive-backup.yaml")).read()
lines = raw[raw.index("    command: |\n") + len("    command: |\n"):].splitlines()
cmd = "\n".join(l[6:] for l in lines)
fails = 0


def check(ok, msg):
    global fails
    print(("ok   " if ok else "FAIL ") + msg)
    fails += 0 if ok else 1


def run(unit_rc):
    with tempfile.TemporaryDirectory() as t:
        log = os.path.join(t, "calls")

        def stub(name, body):
            p = os.path.join(t, name)
            open(p, "w").write("#!/bin/sh\n" + body)
            os.chmod(p, 0o755)

        # ssh behaves like the real target: the login shell is fish, so a command line that only POSIX sh
        # understands (assignments, $?) is refused; `bash -s` reads the script from stdin.
        stub("ssh", 'for a; do last=$a; prev=$cur; cur=$a; done\n'
             '[ "$prev $last" = "bash -s" ] && exec bash -s\n'
             'case "$last" in *=\\$*|*\\$\\?*) echo "fish: Unsupported use of =" >&2; exit 127;; esac\n'
             'exec sh -c "$last"\n')
        stub("tar", "cat >/dev/null 2>&1 </dev/null; exit 0\n")
        stub("mkdir", "exit 0\n")
        stub("sudo", 'echo "$*" >> %s\n[ "$1" = systemd-run ] && exit %d\necho journal-line\n' % (log, unit_rc))
        env = dict(os.environ, PATH=t + ":" + os.environ["PATH"], SSH="ssh", OCI_APPS="host", LIB=t)
        r = subprocess.run(["sh", "-c", cmd], env=env, capture_output=True, text=True, timeout=30)
        return r, open(log).read() if os.path.exists(log) else ""


r, calls = run(0)
check(r.returncode == 0, "a successful unit ends the step 0 (rc=%d %s)" % (r.returncode, r.stderr[:200]))
check("systemd-run --unit=git-drive-backup" in calls, "the script runs as the named transient unit")
for flag in ("--uid=ubuntu", "--setenv=HOME=/home/ubuntu", "--wait", "--collect"):
    check(flag in calls, "unit flag " + flag)
check("--pipe" not in calls and "--scope" not in calls, "the unit is not tied to the ssh session's pipes or scope")
check("journal-line" in r.stdout, "the unit's journal reaches the step log")
r, _ = run(3)
check(r.returncode == 3, "a failed unit fails the step with its code (rc=%d)" % r.returncode)

# The export must not need a checkout: run the job's own clone flags and archive on a throwaway repo.
job = open(os.path.join(here, "lib", "git-drive-backup.sh")).read()
flags = job[job.rindex("git clone ") + len("git clone "):job.index(" git@github.com:diegonmarcos/'\"$repo\"'")].split()
check("--no-checkout" in flags, "the clone makes no working-tree checkout")


def export(clone_flags):
    with tempfile.TemporaryDirectory() as t:
        script = ("set -e; cd %s; git init -q -b main s; cd s; mkdir d; echo hi > d/f; git add d/f; "
                  "git -c user.email=a@b -c user.name=a commit -qm x; cd ..; git clone %s file://%s/s r; cd r; "
                  "[ -e d/f ] && echo CHECKED-OUT; git rev-parse HEAD >/dev/null; git archive --format=tar HEAD | tar -t") % (t, " ".join(clone_flags), t)
        return subprocess.run(["bash", "-c", script], capture_output=True, text=True, timeout=60).stdout.split()


got = export(flags)
check("d/f" in got and "CHECKED-OUT" not in got, "the archive holds the files without a checkout (%s)" % got)
check("CHECKED-OUT" in export([f for f in flags if f != "--no-checkout"]), "M checkout restored is proven red")
sys.exit(1 if fails else 0)
