#!/usr/bin/env python3
"""#1820 tester: ops_docker-prune removes superseded fleet images safely.
P1 runs daily; P2 superseded step present; P3 limited to ghcr.io/diegonmarcos/* and tag <none>;
P4 skips any image a container (running or stopped) references; P5 never forces, never prunes -a,
never prunes volumes; P6 the step actually executes: simulated on a fake docker CLI.
P7 (2026-11-30 failure) an unreachable VM can neither hang the run nor crash the arithmetic: ssh has a connect timeout,
the BEFORE/AFTER delta is numeric-guarded, every VM is still visited, and the DAG ends red with UNREACHABLE.
P8 (2026-12-09) the used-space probe works on a BusyBox df (oci-apps): no `df --output`, a reachable VM is
measured and never reported UNREACHABLE; proven with a fake ssh that runs the remote command against a BusyBox-like df."""
import os, re, subprocess, sys, tempfile, textwrap
here = os.path.dirname(os.path.abspath(__file__))
y = open(os.path.join(here, "ops_docker-prune.yaml")).read()
import yaml  # Dagu parses the file as YAML: a heredoc at column 0 ends the block scalar (live failure 2026-11-20)
try:
    parsed = yaml.safe_load(y)
    cmd_parsed = parsed["steps"][0]["command"]
    yaml_ok = True
except Exception as e:
    print("parse error:", e); cmd_parsed = ""; yaml_ok = False
fails = 0
def check(name, cond):
    global fails
    print(("ok   " if cond else "FAIL ") + name); fails += 0 if cond else 1
check("P0 the DAG parses as YAML (as Dagu loads it)", yaml_ok)
check("P1 daily schedule", 'schedule: "0 4 * * *"' in y)
check("P2 superseded step present", "superseded fleet images removed" in y)
check("P3 ghcr fleet repo + <none> tag only", 'reference=ghcr.io/diegonmarcos/*' in y and '$1=="<none>"' in y)
check("P4 skips images a container references", 'docker ps -a -q --filter ancestor="$id"' in y)
check("P4b remote script runs under sh, not the login shell (fish)", 'sh -s' in y and "<<'REMOTE'" in y)
code = "\n".join(l for l in y.splitlines() if not l.lstrip().startswith("#"))
check("P5 no rmi -f, no prune -a, no volume prune (command lines)", not re.search(r"rmi -f|prune -a|prune -af|volume prune", code))
# P6: extract the remote one-liner and run it against a fake docker
m = re.search(r"<<'REMOTE'.*?\n(.*?)\nREMOTE\n", cmd_parsed, re.S)
check("P6a remote script extractable", bool(m))
if m:
    cmd = m.group(1)
    d = tempfile.mkdtemp()
    fake = textwrap.dedent('''\
        #!/bin/sh
        case "$1" in
          images) printf '%s\\n' '<none> aaa111' '<none> bbb222' 'latest ccc333' ;;
          ps) [ "$5" = "ancestor=bbb222" ] && echo c1 ;;
          rmi) echo "$2" >> "$LOG" ;;
        esac
    ''')
    open(os.path.join(d, "docker"), "w").write(fake); os.chmod(os.path.join(d, "docker"), 0o755)
    log = os.path.join(d, "rmi.log")
    out = subprocess.run(["sh", "-s"], input=cmd, env={"PATH": d + ":/usr/bin:/bin", "LOG": log}, capture_output=True, text=True).stdout
    removed = open(log).read().split() if os.path.exists(log) else []
    check("P6b removes only the unreferenced <none> image (aaa111)", removed == ["aaa111"])
    check("P6c reports the count", "superseded fleet images removed: 1" in out)
# P7: the 2026-11-30 04:00 failure. ssh to oci-mail hung ~9 min (no connect timeout) and BEFORE/AFTER="?" then
# crashed `$(( (BEFORE - AFTER) / 1024 ))` with "arithmetic syntax error" (exit 2), skipping the VMs after it.
check("P7a ssh has a ConnectTimeout and BatchMode (an unreachable VM cannot hang the run)", "ConnectTimeout=" in y and "BatchMode=yes" in y)
check("P7b the freed-space delta is guarded against non-numeric BEFORE/AFTER", '*[!0-9]*' in y and 'UNREACHABLE' in y)
d2 = tempfile.mkdtemp()
open(os.path.join(d2, "ssh"), "w").write("#!/bin/sh\nexit 255\n"); os.chmod(os.path.join(d2, "ssh"), 0o755)
open(os.path.join(d2, "curl"), "w").write("#!/bin/sh\nexit 0\n"); os.chmod(os.path.join(d2, "curl"), 0o755)
r = subprocess.run(["bash", "-c", cmd_parsed], env={"PATH": d2 + ":/usr/bin:/bin", "SSH": "ssh", "NTFY_URL": "http://x",
    "VM_LIST": "10.0.0.6:oci-apps:ubuntu 10.0.0.3:oci-mail:ubuntu 10.0.0.1:gcp-proxy:diego"}, capture_output=True, text=True, timeout=60)
check("P7c all-unreachable run reports every VM (no early crash) and no arithmetic error", r.stdout.count("=== Pruning") == 3 and "arithmetic" not in r.stderr)
check("P7d all-unreachable run exits 1 with an UNREACHABLE line (red, but only after the loop)", r.returncode == 1 and "UNREACHABLE (not pruned): oci-apps oci-mail gcp-proxy" in r.stdout)
# P8: oci-apps' df is BusyBox (no --output). A reachable VM must be measured, not reported UNREACHABLE.
def p8(command):
    d3 = tempfile.mkdtemp()
    w = lambda n, body: (open(os.path.join(d3, n), "w").write(body), os.chmod(os.path.join(d3, n), 0o755))
    w("df", '#!/bin/sh\ncase "$1" in -Pk) printf "%s\\n" "Filesystem 1024-blocks Used Available Capacity Mounted on" "/dev/sda1 151263856 141627692 9619780 94% /";; *) echo "df: unrecognized option $1" >&2; exit 1;; esac\n')
    w("docker", '#!/bin/sh\n[ "$1 $2" = "image prune" ] && echo "Total reclaimed space: 0B"\nexit 0\n')
    w("curl", "#!/bin/sh\nexit 0\n")
    # fake ssh: drop options and the user@host, run the remote command locally with the fakes first on PATH
    w("ssh", '#!/bin/sh\nwhile [ $# -gt 0 ]; do case "$1" in -i|-o) shift 2;; *@*) shift; break;; *) shift;; esac; done\nexec sh -c "$*"\n')
    return subprocess.run(["bash", "-c", command], env={"PATH": d3 + ":/usr/bin:/bin", "SSH": "ssh", "NTFY_URL": "http://x",
        "VM_LIST": "10.0.0.6:oci-apps:ubuntu"}, capture_output=True, text=True, timeout=60)
r8 = p8(cmd_parsed)
check("P8a no `df --output` in the DAG (BusyBox df rejects it)", "df --output" not in code)
check("P8b a reachable BusyBox-df VM is measured (freed ~0MB) and the run exits 0", r8.returncode == 0 and "freed ~0MB" in r8.stdout and "UNREACHABLE" not in r8.stdout)
mut = cmd_parsed.replace("df -Pk / | awk 'NR==2{print \\$3}'", "df --output=used / | tail -1")
check("P8m mutation back to `df --output` is caught (reported UNREACHABLE, exit 1)", mut != cmd_parsed and p8(mut).returncode == 1)
sys.exit(1 if fails else 0)
