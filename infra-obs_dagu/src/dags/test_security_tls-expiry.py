#!/usr/bin/env python3
"""security_tls-expiry: a mesh-scope name is connected by the mesh resolver's A record (the container's libc
races a public resolver for it), a public name is untouched, an unreadable or expiring certificate still alerts."""
import json, os, subprocess, sys, tempfile
import yaml

here = os.path.dirname(os.path.abspath(__file__))
cmd = yaml.safe_load(open(os.path.join(here, "security_tls-expiry.yaml")))["steps"][0]["command"]
fails = 0


def check(name, cond):
    global fails
    print(("ok   " if cond else "FAIL ") + name)
    fails += 0 if cond else 1


def run(command=cmd, checkend=0, dig="10.0.0.6"):
    with tempfile.TemporaryDirectory() as d:
        cons = os.path.join(d, "cons.json")
        json.dump({"services": {
            "wg": {"domain": "mesh.example", "monitoring": {"tls_check": True, "dns_scope": "mesh"}},
            "web": {"domain": "web.example/path", "monitoring": {"tls_check": True}}}}, open(cons, "w"))

        def stub(name, body):
            p = os.path.join(d, name)
            open(p, "w").write("#!/bin/sh\n" + body)
            os.chmod(p, 0o755)

        stub("dig", 'echo "%s"\n' % dig)
        # the handshake by name fails for the mesh domain, as inside the dagu container
        stub("openssl", 'case "$*" in\n'
             's_client*"-connect mesh.example:443"*) exit 1;;\n'
             's_client*) echo "$*" >> %s/conn; echo CERT;;\n'
             '*-enddate*) grep -q CERT && echo "notAfter=Dec  3 2030";;\n'
             '*-checkend*) exit %d;;\n'
             'esac\n' % (d, checkend))
        stub("curl", 'for a; do last=$a; done; echo "$last" >> %s/posts\n' % d)
        c = command.replace("/var/lib/dagu/data/cloud-source/1_cloud-configs/dist/_cloud-data-consolidated.json", cons)
        env = {"PATH": d + ":" + os.environ["PATH"], "NTFY_URL": "http://x", "MON_TARGETS": "", "RUNNER_TEMP": d}
        r = subprocess.run(["bash", "-ec", c], env=env, capture_output=True, text=True, timeout=30)
        read = lambda f: open(os.path.join(d, f)).read() if os.path.exists(os.path.join(d, f)) else ""
        return r, read("conn"), read("posts")


r, conn, posts = run()
check("mesh name connects to the resolver's A record with its own SNI", "-servername mesh.example -connect 10.0.0.6:443" in conn)
check("public name is connected by name", "-servername web.example -connect web.example:443" in conn)
check("healthy: exit 0, no post", r.returncode == 0 and posts == "")
r, _, posts = run(dig="")
check("mesh name the resolver cannot answer is still an alert", r.returncode == 1 and "mesh.example: COULD NOT READ" in posts)
r, _, posts = run(checkend=1)
check("an expiring certificate is still an alert", r.returncode == 1 and "expires within 14 days" in posts)
r, _, posts = run(cmd.replace('[ -z "$IP" ] || TARGET=$IP ;;', ":;;"))
check("M mesh address ignored is proven red", r.returncode == 1 and "mesh.example: COULD NOT READ" in posts)
sys.exit(1 if fails else 0)
