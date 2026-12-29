#!/usr/bin/env python3
"""#2235 #2473 the mail-store backup: stalwart is unpaused even when the copy fails, what leaves is encrypted and
restorable, no local copy stays, and older Drive copies go only after the new one is verified."""
import importlib.util, os, subprocess, sys, tempfile

here = os.path.dirname(os.path.abspath(__file__))
SH = open(os.path.join(here, "lib", "mail-backup.sh")).read()


def run(script, fail_copy=False):
    with tempfile.TemporaryDirectory() as t:
        bin_, vol, work = (os.path.join(t, x) for x in ("bin", "vol", "work"))
        os.makedirs(bin_); os.makedirs(vol)
        open(os.path.join(vol, "mail.db"), "w").write("secret mail body\n")
        log = os.path.join(t, "calls")

        def stub(name, body):
            p = os.path.join(bin_, name)
            open(p, "w").write("#!/bin/sh\n" + body)
            os.chmod(p, 0o755)

        stub("docker", 'echo "docker $1" >> %s\n[ "$1" = run ] || exit 0\nls %s/out/*.enc >/dev/null || exit 1\n'
             '! grep -q "secret mail body" %s/out/*.enc\n' % (log, work, work))
        stub("sudo", ('[ "$1" = timeout ] && exit 1\n' if fail_copy else "") + 'exec "$@"\n')
        p = os.path.join(t, "mail-backup.sh")
        open(p, "w").write(script)
        env = dict(os.environ, PATH=bin_ + ":" + os.environ["PATH"], MB_VOLUME=vol, MB_WORK=work,
                   MB_MIN_FREE_MB="1", MAIL_BACKUP_PASSWORD="test-only")
        r = subprocess.run(["bash", p], env=env, capture_output=True, text=True, timeout=60)
        calls = open(log).read().split("\n") if os.path.exists(log) else []
        left = [d for d in ("snap", "out") if os.path.exists(os.path.join(work, d))]
        return r, calls, left


def verdict(script):
    r, calls, left = run(script)
    if r.returncode or "docker pause" not in calls or "docker run" not in calls or left:
        return "good run: rc=%d calls=%s left=%s %s" % (r.returncode, calls, left, r.stderr[-300:])
    if "docker unpause" not in calls or calls.index("docker unpause") > calls.index("docker run"):
        return "stalwart stays paused during the upload"
    r, calls, left = run(script, fail_copy=True)
    if r.returncode == 0 or "docker unpause" not in calls or "docker run" in calls:
        return "failed copy: rc=%d calls=%s" % (r.returncode, calls)
    return None


assert not (v := verdict(SH)), v
mutants = {
    "no unpause": SH.replace('docker unpause "$CONTAINER" >/dev/null; PAUSED=0', 'PAUSED=0'),
    "plaintext upload": SH.replace('| openssl enc -aes-256-cbc -pbkdf2 -salt -pass env:MAIL_BACKUP_PASSWORD -out "$F"', '> "$F"'),
    "local copy stays": SH.replace('  sudo rm -rf "${W:?}/snap" "${W:?}/out"\n', '  :\n'),
}
for name, m in mutants.items():
    assert m != SH and verdict(m), "mutant survived: " + name

spec = importlib.util.spec_from_file_location("mb", os.path.join(here, "lib", "mail-backup.py"))
mb = importlib.util.module_from_spec(spec); spec.loader.exec_module(mb)


class Drive:
    ROOT = "B10_Backup"

    def __init__(self, good):
        self.good = good
        self.files = [{"id": str(i), "name": "stalwart-202601%02d.tar.gz.enc" % i} for i in range(1, 10)]

    def folder(self, parent, name): return name
    def children(self, pid): return list(self.files)
    def md5(self, path): return "abc"
    def put(self, path, parent, existing, name):
        self.files.append({"id": "new", "name": name, "md5Checksum": "abc" if self.good else "bad"})
    def rm(self, fid): self.files = [f for f in self.files if f["id"] != fid]


d = Drive(True)
mb.upload("/x/stalwart-20261231.tar.gz.enc", d)
assert len(d.files) == mb.KEEP and any(f["id"] == "new" for f in d.files), d.files
d = Drive(False)
try:
    mb.upload("/x/stalwart-20261231.tar.gz.enc", d)
    sys.exit("an unverified upload passed")
except SystemExit as e:
    assert "md5" in str(e), e
assert len(d.files) == 10, "older copies were removed although the new one is not verified"
print("ok   mail backup: unpaused on failure, encrypted and restorable, no local copy, retention only after verify")
