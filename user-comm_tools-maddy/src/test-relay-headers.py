#!/usr/bin/env python3
"""#2379 What leaves for the OCI relay. A real maddy (the image's version) serves the rendered template and relays to a
fake relay on loopback. Each relayed message must carry exactly one List-Unsubscribe (ours, or the sender's own when it
brought one) and no maddy DKIM-Signature (the OCI relay signs; maddy's own key never matched DNS). Mutants (maddy
signs again; no header command; the header added even when the sender has one) must turn red.
Run: python3 src/test-relay-headers.py   (docker + openssl; or MADDY_BIN=/path/to/maddy)"""
import json, os, re, secrets, shutil, smtplib, socket, ssl, subprocess, sys, tempfile, threading, time

HERE = os.path.dirname(os.path.abspath(__file__))
BUILD = json.load(open(os.path.join(HERE, "..", "build.json")))
TPL = open(os.path.join(HERE, "templates", "maddy.conf.tpl.tpl")).read()
SCRIPT = open(os.path.join(HERE, "mail-list-unsubscribe.sh")).read()
IMAGE = "foxcpp/maddy:0.9"
PORTS = {p["port"]: p for p in BUILD["containers"]["app"]["extra_ports"]}
URL = BUILD["oci_relay"]["list_unsubscribe_url"]
OWN = "https://sender.example.org/own"
SENDER = "noreply@example.org"
LOGIN = secrets.token_hex(12)  # the throwaway account of one run


def fail(msg):
    print("FAIL " + msg)
    sys.exit(1)


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Relay(threading.Thread):
    """Just enough SMTP to take maddy's deliveries and keep the DATA bytes."""

    def __init__(self):
        super().__init__(daemon=True)
        self.sock = socket.socket()
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(8)
        self.port = self.sock.getsockname()[1]
        self.messages = []

    def run(self):
        while True:
            try:
                c, _ = self.sock.accept()
            except OSError:
                return
            threading.Thread(target=self.serve, args=(c,), daemon=True).start()

    def serve(self, c):
        f = c.makefile("rb")
        say = lambda line: c.sendall(line.encode() + b"\r\n")
        say("220 relay")
        for line in f:
            verb = line[:4].upper()
            if verb == b"DATA":
                say("354 go")
                data = []
                for d in f:
                    if d == b".\r\n":
                        break
                    data.append(d[1:] if d.startswith(b".") else d)
                self.messages.append(b"".join(data))
                say("250 ok")
            elif verb == b"QUIT":
                say("221 bye")
                break
            else:
                say("250 relay" if verb in (b"EHLO", b"HELO") else "250 ok")
        c.close()


def render(tpl, root, ports, relay_port):
    def listen(m):
        n = int(m.group(1))
        scheme = "tls" if PORTS[n]["protocol"] == "tls" else "tcp"
        return f"{scheme}://127.0.0.1:{ports.setdefault(n, free_port())}"

    s = re.sub(r"@LISTEN_(\d+)@", listen, tpl)
    for scheme, port in (("tls", 465), ("tls", 993), ("tcp", 143)):
        s = re.sub(rf"{scheme}://127\.0\.0\.1:{port}(?!\d)", lambda _m, sc=scheme: f"{sc}://127.0.0.1:{free_port()}", s)
    for k, v in {"MAIL_DOMAIN": "mail.example.org", "DOMAIN": "example.org", "OCI_RELAY_HOST": "127.0.0.1",
                 "OCI_RELAY_PORT": str(relay_port), "STALWART_RELAY_HOST": "127.0.0.1", "STALWART_RELAY_PORT": "1",
                 "LIST_UNSUBSCRIBE_URL": URL}.items():
        s = s.replace(f"@{k}@", v)
    s = s.replace("@ALIAS_ENTRIES@", "\n".join(f"        entry {a} {u['name']}@$(primary_domain)"
                                             for u in BUILD["users"].values() for a in u.get("aliases", [])))
    # the fake relay speaks neither TLS nor AUTH
    s = s.replace("    auth plain {env:OCI_RELAYUSER} {env:OCI_RELAYPASSWORD}\n    starttls yes\n", "    starttls no\n")
    s = s.replace("/usr/local/bin/mail-sieve-subset-delivery-shadow", "/bin/true")
    s = s.replace("/etc/maddy/mail-list-unsubscribe.sh", "/data/mail-list-unsubscribe.sh")
    s = s.replace("/data/", root + "/")
    return f"state_dir {root}/state\nruntime_dir {root}/run\n" + s


def headers(raw):
    head, _, body = raw.partition(b"\r\n\r\n")
    fields = []
    for line in head.split(b"\r\n"):
        if line[:1] in (b" ", b"\t") and fields:
            fields[-1] += b"\r\n" + line
        else:
            fields.append(line)
    return [(f.split(b":", 1)[0].strip().lower(), f) for f in fields], body


def value(field):
    return re.sub(r"[ \t]+", " ", field.split(b":", 1)[1].replace(b"\r\n", b"").decode()).strip()


def probe(tpl, script):
    w = tempfile.mkdtemp()
    name = f"maddyrelay-{os.getpid()}-{free_port()}"
    binary = os.environ.get("MADDY_BIN")
    root = w if binary else "/data"
    ports = {}
    relay = Relay()
    relay.start()
    try:
        os.makedirs(os.path.join(w, "tls"))
        run = lambda *a: subprocess.run(a, check=True, capture_output=True).stdout
        run("openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost",
            "-keyout", f"{w}/tls/privkey.pem", "-out", f"{w}/tls/fullchain.pem")
        with open(os.path.join(w, "mail-list-unsubscribe.sh"), "w") as f:
            f.write(script)
        with open(os.path.join(w, "maddy.conf"), "w") as f:
            f.write(render(tpl, root, ports, relay.port))
        maddy = [binary] if binary else ["docker", "exec", name, "maddy"]
        log = open(os.path.join(w, "log"), "w")
        if binary:
            cmd = [binary, "--config", f"{w}/maddy.conf", "run"]
        else:
            cmd = ["docker", "run", "--rm", "--name", name, "--network", "host", "-v", f"{w}:/data", IMAGE]
        proc = subprocess.Popen(cmd, stdout=log, stderr=subprocess.STDOUT)
        logtail = lambda: open(os.path.join(w, "log")).read()[-2000:]
        try:
            for _ in range(240):
                if proc.poll() is not None:
                    fail("maddy exited:\n" + logtail())
                try:
                    socket.create_connection(("127.0.0.1", ports[465]), 1).close()
                    break
                except OSError:
                    time.sleep(0.5)
            else:
                fail("maddy never listened on 465:\n" + logtail())
            run(*maddy, "--config", f"{root}/maddy.conf", "creds", "create", "-p", LOGIN, SENDER)
            s = smtplib.SMTP_SSL("127.0.0.1", ports[465], timeout=30, context=ssl._create_unverified_context())
            s.login(SENDER, LOGIN)
            for subject, extra in (("plain", ""), ("own", f"List-Unsubscribe: <{OWN}>\r\n")):
                s.sendmail(SENDER, ["someone@elsewhere.example"],
                           f"From: {SENDER}\r\nTo: someone@elsewhere.example\r\nSubject: {subject}\r\n{extra}\r\n"
                           f"List-Unsubscribe: in the body is not a header\r\n\r\n.dot  line \r\n")
            s.quit()
            # RCPT on the inbound MX for every declared alias: its owner's mailbox must answer for it
            for user in BUILD["users"].values():
                if user.get("aliases"):
                    run(*maddy, "--config", f"{root}/maddy.conf", "imap-acct", "create", f"{user['name']}@example.org")
            mx = smtplib.SMTP("127.0.0.1", ports[25], timeout=30)
            mx.ehlo()
            refused = []
            for alias in ["postmaster"] + [a for u in BUILD["users"].values() for a in u.get("aliases", [])]:
                mx.mail("reports@elsewhere.example")
                if mx.rcpt(f"{alias}@example.org")[0] != 250:
                    refused.append(alias)
                mx.rset()
            mx.quit()
            if refused:
                return f"the MX refuses the declared alias(es) {sorted(set(refused))}"
            for _ in range(120):
                if len(relay.messages) >= 2:
                    break
                time.sleep(0.5)
            else:
                fail(f"the relay got {len(relay.messages)} of 2 messages:\n" + logtail())
            return verdict(relay.messages)
        finally:
            if not binary:
                subprocess.run(["docker", "rm", "-f", name], capture_output=True)
            proc.terminate()
            proc.wait(timeout=30)
    finally:
        relay.sock.close()
        shutil.rmtree(w, ignore_errors=True)


def verdict(messages):
    for raw in messages:
        fields, _ = headers(raw)
        subject = next(value(f) for n, f in fields if n == b"subject")
        got = [value(f) for n, f in fields if n == b"list-unsubscribe"]
        want = [f"<{OWN if subject == 'own' else URL}>"]
        if got != want:
            return f"'{subject}': List-Unsubscribe {got}, expected {want}"
        if any(n == b"dkim-signature" for n, _ in fields):
            return f"'{subject}': maddy signed it; only the relay signs"
    return None


result = probe(TPL, SCRIPT)
if result:
    fail(result)
mutants = {
    "aliases not rendered": (TPL.replace("@ALIAS_ENTRIES@\n", ""), SCRIPT),
    "maddy signs again": (TPL.replace("            deliver_to &remote_queue\n", "            modify {\n                dkim $(primary_domain) $(local_domains) default\n            }\n            deliver_to &remote_queue\n"), SCRIPT),
    "no header command": (re.sub(r"(?m)^ *command /bin/sh /etc/maddy/mail-list-unsubscribe.sh.*\n", "", TPL), SCRIPT),
    "header added even when the sender has one": (TPL, SCRIPT.replace("&& exit 0", "; true")),
}
for name, (tpl, script) in mutants.items():
    assert (tpl, script) != (TPL, SCRIPT), name
    if probe(tpl, script) is None:
        fail(f"mutant survived: {name}")
print(f"ok   relay: one List-Unsubscribe (ours, or the sender's own), no maddy signature; {len(mutants)} mutants red")
