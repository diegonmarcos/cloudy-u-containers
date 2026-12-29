#!/usr/bin/env python3
"""The mesh-only :587 submission listener (Dagu failure mails). A real maddy (the image's version) serves the rendered
template on loopback: STARTTLS is offered, AUTH is neither offered nor accepted before TLS, and after it 587 and 465
offer PLAIN and never LOGIN (#2269: no client needs it). Both endpoints import the one submission_pipeline snippet. The
declared :587 bind is the mesh address alone. Mutants (`insecure_auth yes` in the shared pipeline; `sasl_login yes` on
465; `sasl_login yes` back on 587) must turn red.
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
    blocks = re.findall(r"(?m)^submission (.*) \{\n((?:    .*\n|\n)*?)\}$", TPL)
    if len(blocks) != 2:
        fail(f"expected two submission endpoints (465, 587), found {len(blocks)}")
    by = {("465" if "@LISTEN_465@" in h else "587" if "@LISTEN_587@" in h else h): b for h, b in blocks}
    if set(by) != {"465", "587"} or any("@LISTEN_465@" in h and "@LISTEN_587@" in h for h, _ in blocks):
        fail("465 and 587 must be separate endpoints, one each")
    for port, body in by.items():
        lines = [l.strip() for l in body.splitlines() if l.strip() and not l.strip().startswith("#")]
        want = ["import submission_pipeline"]
        if lines != want:
            fail(f"{port} endpoint must hold exactly {want} (shared pipeline, no drift), has {lines}")
    if TPL.count("(submission_pipeline) {") != 1:
        fail("the submission_pipeline snippet must be defined once")
    if re.search(r"(?m)^\s*insecure_auth\s+yes", TPL):
        fail("insecure_auth must stay off")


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
    # The template's literal loopback listeners get their own free ports. Match the WHOLE port only: a plain
    # replace also hit the prefix of a just-substituted free port (tls://127.0.0.1:46597 -> ...:<new>97, an invalid
    # port maddy refused: CI run 51583924365).
    for scheme, port in (("tls", 465), ("tls", 993), ("tcp", 143)):
        s = re.sub(rf"{scheme}://127\.0\.0\.1:{port}(?!\d)", lambda _m, sc=scheme: f"{sc}://127.0.0.1:{free_port()}", s)
    for k, v in {"MAIL_DOMAIN": "mail.example.org", "DOMAIN": "example.org", "OCI_RELAY_HOST": "127.0.0.1",
                 "OCI_RELAY_PORT": "1", "LIST_UNSUBSCRIBE_URL": "https://example.org/u", "STALWART_RELAY_HOST": "127.0.0.1", "STALWART_RELAY_PORT": "1"}.items():
        s = s.replace(f"@{k}@", v)
    s = s.replace("@ALIAS_ENTRIES@", "\n".join(f"        entry {a} {u['name']}@$(primary_domain)"
                                             for u in BUILD["users"].values() for a in u.get("aliases", [])))
    s = s.replace("/usr/local/bin/mail-sieve-subset-delivery-shadow", "/bin/true")  # image-external filter, delivery only
    s = s.replace("/data/", root + "/")
    return f"state_dir {root}/state\nruntime_dir {root}/run\n" + s


def probe(tpl):
    """Serve tpl and return (starttls offered, AUTH before TLS offered, plaintext AUTH code, 587 AUTH mechanisms after
    TLS, 465 AUTH mechanisms); a mechanism set is empty when AUTH is not offered."""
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
            late = set(s.esmtp_features.get("auth", "").upper().split())
            s.close()
            t = smtplib.SMTP_SSL("127.0.0.1", ports[465], timeout=15, context=ctx)
            t.ehlo("t.example.org")
            implicit = set(t.esmtp_features.get("auth", "").upper().split())
            t.close()
            return starttls, early, code, late, implicit
        finally:
            if not binary:
                subprocess.run(["docker", "rm", "-f", name], capture_output=True)
            proc.terminate()
            proc.wait(timeout=30)
    finally:
        shutil.rmtree(w, ignore_errors=True)


def verdict(starttls, early, code, late, implicit):
    if not starttls: return "587 does not offer STARTTLS"
    if early or code < 500: return f"587 takes AUTH before TLS (advertised={early}, reply {code})"
    if late != {"PLAIN"}: return f"587 must offer exactly PLAIN after STARTTLS, offers {sorted(late)}"
    if implicit != {"PLAIN"}: return f"465 must offer exactly PLAIN (no LOGIN), offers {sorted(implicit)}"
    return None


static()
result = probe(TPL)
err = verdict(*result)
if err: fail(err)
mutants = {
    "insecure_auth in the shared pipeline": TPL.replace("    auth &local_authdb\n", "    auth &local_authdb\n    insecure_auth yes\n", 1),
    "sasl_login on 465": TPL.replace("tls://127.0.0.1:465 {\n", "tls://127.0.0.1:465 {\n    sasl_login yes\n", 1),
    "sasl_login back on 587": TPL.replace("submission @LISTEN_587@ {\n", "submission @LISTEN_587@ {\n    sasl_login yes\n", 1),
}
for name, mutant in mutants.items():
    assert mutant != TPL, name
    if verdict(*probe(mutant)) is None: fail(f"mutant survived: {name}")
print(f"ok   587: STARTTLS offered, AUTH refused before TLS ({result[2]}), PLAIN only after TLS, as 465; "
      f"one shared pipeline; mesh bind only; {len(mutants)} mutants red")
