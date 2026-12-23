#!/usr/bin/env python3
"""The mesh-only :587 submission listener (Dagu failure mails). A real maddy (the image's version) serves the rendered
template on loopback: STARTTLS is offered, AUTH is neither offered nor accepted before TLS, 465 still offers AUTH. The
declared :587 bind is the mesh address alone. A mutant with `insecure_auth yes` must turn red.
Run: python3 src/test-submission-587.py   (docker; or MADDY_BIN=/path/to/maddy)"""
import json, os, re, shutil, smtplib, socket, ssl, subprocess, sys, tempfile, time

HERE = os.path.dirname(os.path.abspath(__file__))
BUILD = json.load(open(os.path.join(HERE, "..", "build.json")))
TPL = open(os.path.join(HERE, "templates", "maddy.conf.tpl.tpl")).read()
IMAGE = "foxcpp/maddy:0.9"
PORTS = {p["port"]: p for p in BUILD["containers"]["app"]["extra_ports"]}


def fail(msg):
    print("FAIL " + msg)
    sys.exit(1)


def static():
    p = PORTS.get(587) or fail("build.json declares no extra_ports 587")
    binds = p["bind"] if isinstance(p["bind"], list) else [p["bind"]]
    if binds != ["10.0.0.3"] or p["protocol"] != "tcp":
        fail(f"587 must be plain tcp (STARTTLS) on the mesh address only, declared {p['protocol']} {binds}")
    heads = re.findall(r"(?m)^submission (.*) \{$", TPL)
    if len(heads) != 1 or "@LISTEN_465@" not in heads[0] or "@LISTEN_587@" not in heads[0]:
        fail("465 and 587 must be one submission endpoint (same auth and pipeline)")


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def render(tpl, root, ports):
    def listen(m):
        n = int(m.group(1))
        scheme = "tls" if PORTS[n]["protocol"] == "tls" else "tcp"
        return f"{scheme}://127.0.0.1:{ports.setdefault(n, free_port())}"

    s = re.sub(r"@LISTEN_(\d+)@", listen, tpl)
    for lit in ("tls://127.0.0.1:465", "tls://127.0.0.1:993", "tcp://127.0.0.1:143"):
        s = s.replace(lit, f"{lit.split('://')[0]}://127.0.0.1:{free_port()}")
    for k, v in {"MAIL_DOMAIN": "mail.example.org", "DOMAIN": "example.org", "OCI_RELAY_HOST": "127.0.0.1",
                 "OCI_RELAY_PORT": "1", "STALWART_RELAY_HOST": "127.0.0.1", "STALWART_RELAY_PORT": "1"}.items():
        s = s.replace(f"@{k}@", v)
    s = s.replace("/usr/local/bin/mail-sieve-subset-delivery-shadow", "/bin/true")  # image-external filter, delivery only
    s = s.replace("/data/", root + "/")
    return f"state_dir {root}/state\nruntime_dir {root}/run\n" + s


def probe(tpl):
    """Serve tpl and return (starttls offered, AUTH before TLS offered, plaintext AUTH code, AUTH after TLS, 465 AUTH)."""
    w = tempfile.mkdtemp()
    name = f"maddy587-{os.getpid()}-{free_port()}"
    binary = os.environ.get("MADDY_BIN")
    root = w if binary else "/data"
    ports = {}
    try:
        os.makedirs(os.path.join(w, "tls"))
        os.makedirs(os.path.join(w, "dkim"))
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost",
                        "-keyout", f"{w}/tls/privkey.pem", "-out", f"{w}/tls/fullchain.pem"], check=True, capture_output=True)
        with open(os.path.join(w, "maddy.conf"), "w") as f:
            f.write(render(tpl, root, ports))
        env = dict(os.environ, OCI_RELAYUSER="u", OCI_RELAYPASSWORD="p")
        log = open(os.path.join(w, "log"), "w")
        if binary:
            cmd = [binary, "--config", f"{w}/maddy.conf", "run"]
        else:
            cmd = ["docker", "run", "--rm", "--name", name, "--network", "host", "-e", "OCI_RELAYUSER=u",
                   "-e", "OCI_RELAYPASSWORD=p", "-v", f"{w}:/data", IMAGE]
        proc = subprocess.Popen(cmd, env=env, stdout=log, stderr=subprocess.STDOUT)
        try:
            for _ in range(240):
                if proc.poll() is not None:
                    fail("maddy exited:\n" + open(os.path.join(w, "log")).read()[-2000:])
                try:
                    socket.create_connection(("127.0.0.1", ports[587]), 1).close()
                    break
                except OSError:
                    time.sleep(0.5)
            else:
                fail("maddy never listened on 587:\n" + open(os.path.join(w, "log")).read()[-2000:])
            ctx = ssl._create_unverified_context()  # self-signed test certificate
            s = smtplib.SMTP("127.0.0.1", ports[587], timeout=15)
            s.ehlo("t.example.org")
            starttls, early = s.has_extn("starttls"), s.has_extn("auth")
            code = s.docmd("AUTH", "PLAIN AHVAZXhhbXBsZS5vcmcAcHc=")[0]
            s.starttls(context=ctx)
            s.ehlo("t.example.org")
            late = s.has_extn("auth")
            s.close()
            t = smtplib.SMTP_SSL("127.0.0.1", ports[465], timeout=15, context=ctx)
            t.ehlo("t.example.org")
            implicit = t.has_extn("auth")
            t.close()
            return starttls, early, code, late, implicit
        finally:
            if not binary:
                subprocess.run(["docker", "rm", "-f", name], capture_output=True)
            proc.terminate()
            proc.wait(timeout=30)
    finally:
        shutil.rmtree(w, ignore_errors=True)


static()
starttls, early, code, late, implicit = probe(TPL)
if not starttls: fail("587 does not offer STARTTLS")
if early or code < 500: fail(f"587 takes AUTH before TLS (advertised={early}, reply {code})")
if not late: fail("587 offers no AUTH after STARTTLS")
if not implicit: fail("465 no longer offers AUTH")
mutant = TPL.replace("    auth &local_authdb\n", "    auth &local_authdb\n    insecure_auth yes\n", 1)
assert mutant != TPL
if not probe(mutant)[1]: fail("mutant with insecure_auth was not caught")
print(f"ok   587: STARTTLS offered, AUTH refused before TLS ({code}), AUTH after TLS; 465 unchanged; mesh bind only")
