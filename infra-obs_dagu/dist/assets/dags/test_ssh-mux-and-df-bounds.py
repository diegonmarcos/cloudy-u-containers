#!/usr/bin/env python3
"""DAG ssh shares one connection (sshd MaxStartups 3:50:10 dropped our own bursts), and no `docker system df` runs
unbounded (it had not finished after 20 min on the 1 GB VM; copies every 15 min starved the nightly prune)."""
import glob, os, re, shutil, subprocess, sys, tempfile

here = os.path.dirname(os.path.abspath(__file__))
src = os.path.dirname(here)
root = os.path.dirname(os.path.dirname(src))
read = lambda p: open(p).read()
fails = []


def check(name, cond):
    print(("ok   " if cond else "FAIL ") + name)
    if not cond:
        fails.append(name)


def mux_config(dockerfile):
    """The lines the Dockerfile's RUN printf writes into ssh_config.d."""
    m = re.search(r"printf '%s\\n' \\\n((?:\s+'[^']*' \\\n)+)\s+> /etc/ssh/ssh_config\.d/10-mux\.conf", dockerfile)
    return "\n".join(re.findall(r"'([^']*)'", m.group(1))) + "\n" if m else ""


def muxed(dockerfile, compose):
    conf = mux_config(dockerfile)
    want = ("ControlMaster auto", "ControlPath /tmp/ssh-mux-%C", "ControlPersist 120")
    ok = all(w in conf for w in want) and re.search(r"(?m)^\s*init = true;", compose) is not None
    if ok and shutil.which("ssh"):  # what a real ssh resolves from that file with a DAG's own command line
        with tempfile.NamedTemporaryFile("w", suffix=".conf") as f:
            f.write(conf)
            f.flush()
            out = subprocess.run(["ssh", "-G", "-F", f.name, "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=no",
                                  "ubuntu@10.0.0.6"], capture_output=True, text=True).stdout
        ok = "controlmaster auto" in out and "controlpersist 120" in out
    return ok


def overrides(text):
    return re.search(r"Control(Master|Path|Persist)=|\bssh\b[^\n]* -F ", text) is not None


def unbounded_df(text):
    """Command lines that run `docker system df` without a timeout in front."""
    bad = []
    for line in text.splitlines():
        if line.lstrip().startswith(("#", "//")):
            continue
        for m in re.finditer(r"docker system df|\"docker\", \"system\", \"df\"", line):
            before = line[: m.start()]
            if "case " in before or before.rstrip().endswith("`"):
                continue
            if not re.search(r"timeout[\"']?,? (str\(DF_TIMEOUT\), |\d+ )[\"']?$", before):
                bad.append(line.strip())
    return bad


dockerfile, compose = read(os.path.join(src, "code", "Dockerfile")), read(os.path.join(src, "compose.nix"))
dags = sorted(glob.glob(os.path.join(here, "*.yaml")) + glob.glob(os.path.join(here, "lib", "*.sh")) + glob.glob(os.path.join(here, "lib", "*.py")))
report = os.path.join(root, "infra-obs_reports", "src", "src", "cloud-health-full-daily", "src", "ssh.rs")
files = dags + [report]

check("M1 the dagu image shares ssh connections and reaps the masters", muxed(dockerfile, compose))
check("M1 mutant without ControlMaster is caught", not muxed(dockerfile.replace("ControlMaster auto", "ControlMaster no"), compose))
check("M1 mutant without init is caught", not muxed(dockerfile, compose.replace("init = true;", "")))
check("M2 no DAG overrides the sharing", not [f for f in dags if overrides(read(f))])
check("M2 mutant override is caught", overrides("SSH: ssh -o ControlMaster=no -o BatchMode=yes"))
bad = [(os.path.basename(f), l) for f in files for l in unbounded_df(read(f))]
check("D1 every docker system df is time-bounded %s" % (bad or ""), not bad)
for f, needle in ((report, "timeout 60 "), (os.path.join(here, "lib", "disk_budget.py"), '"timeout", str(DF_TIMEOUT), '),
                  (os.path.join(here, "health_disk-guard.yaml"), "timeout 60 "), (os.path.join(here, "ops_capacity-review.yaml"), "timeout 60 ")):
    check("D1 mutant unbounded %s is caught" % os.path.basename(f), unbounded_df(read(f).replace(needle, "")))

# D2 the disk budget survives an over-long `docker system df`: still checked, images reported as not measured
sys.path.insert(0, os.path.join(here, "lib"))
import disk_budget as db  # noqa: E402


def measure_with(code):
    def fake(*args):
        if args[0] == "timeout":
            raise subprocess.CalledProcessError(code, args)
        return "" if args[:2] == ("docker", "ps") else "h\n/dev/sda1 100 50 50 50% /\n"
    db.sh, db.du = fake, lambda *_: 0
    return db.measure()


m = measure_with(124)
check("D2 df over the bound: measured without images", m["images_measured"] is False and m["images"] == 0)
try:
    measure_with(1)
    check("D2 a failing df is still an error", False)
except subprocess.CalledProcessError:
    check("D2 a failing df is still an error", True)

print("FAILED %d" % len(fails) if fails else "PASS test_ssh-mux-and-df-bounds")
sys.exit(1 if fails else 0)
