#!/usr/bin/env python3
"""#2258: lib/mail-failure.sh sends the Dagu failure mail RFC-correct (Dagu 2.5.0's own mailer writes unwrapped base64
that maddy refuses). Runs the real script against a fake curl and proves:
  - opt-in as Dagu's mail_on: a DAG whose file says mail_on.failure: true is mailed, one that does not is not, and a
    DAG whose file is not found is mailed (an unknown opt-in never silences an alert);
  - transport: maddy's mesh name on :587, --ssl-reqd (STARTTLS required, cert verified: no -k/--insecure), AUTH PLAIN;
  - the password reaches curl on stdin (-K -) and never in argv; unset password = exit 1, nothing sent;
  - the message: no line over 76 octets in any base64 part and none over 998 anywhere, one-line headers even for a
    DAG name carrying a newline, every log file of the run attached byte-identical, the cap noted in the body;
  - a failed send exits non-zero (the handler shows failed);
  - base.yaml's failure handler runs it after the ntfy post.
Each rule is proven red by a planted mutant of the script or the template."""
import base64, email, email.policy, os, pathlib, re, subprocess, sys, tempfile

ROOT = pathlib.Path(__file__).resolve().parents[3]
SCRIPT = (ROOT / "infra-obs_dagu/src/dags/lib/mail-failure.sh").read_text()
BASE = (ROOT / "infra-obs_dagu/src/templates/base.yaml.tpl").read_text()
SECRET = "s3cr-t\"x\\y"  # carries the config-escaped characters

FAKE_CURL = """#!/bin/sh
d="$FAKE_DIR"
: > "$d/argv"
for a in "$@"; do printf '%s\\n' "$a" >> "$d/argv"; done
cat > "$d/stdin"
up=""; prev=""
for a in "$@"; do [ "$prev" = "--upload-file" ] && up="$a"; prev="$a"; done
[ -n "$up" ] && cp "$up" "$d/msg.eml"
echo called > "$d/called"
exit "${FAKE_RC:-0}"
"""


def run(script, *, opt_in="true", dag_file=True, password=SECRET, rc=0, name="health_demo", cap=None, logs=None):
    with tempfile.TemporaryDirectory() as t:
        t = pathlib.Path(t)
        (t / "fake").mkdir(); (t / "dags").mkdir(); (t / "logs").mkdir()
        sp = t / "mail-failure.sh"; sp.write_text(script)
        curl = t / "curl"; curl.write_text(FAKE_CURL); curl.chmod(0o755)
        if dag_file:
            (t / "dags" / f"{name.splitlines()[0]}.yaml").write_text(
                f"schedule: '0 * * * *'\nmail_on:\n  failure: {opt_in}\n  success: false\nsteps:\n  - name: x\n    command: 'false'\n")
        logs = logs if logs is not None else {"dag.log": "start\n" + "L" * 10000 + "\nend\n", "run_1/x.out": "step out\n"}
        for fn, body in logs.items():
            (t / "logs" / fn).parent.mkdir(exist_ok=True)
            (t / "logs" / fn).write_text(body)
        env = {"PATH": os.environ["PATH"], "FAKE_DIR": str(t / "fake"), "FAKE_RC": str(rc),
               "MAIL_FAILURE_CURL": str(curl), "DAGU_DAGS_DIR": str(t / "dags"), "DAG_NAME": name,
               "DAG_RUN_ID": "01run", "DAG_RUN_STATUS": "failed", "DAG_RUN_LOG_FILE": str(t / "logs" / "dag.log")}
        if password is not None:
            env["MADDY_NOREPLY_PASSWORD"] = password
        if cap is not None:
            env["MAIL_FAILURE_MAX_ATTACH_BYTES"] = str(cap)
        p = subprocess.run(["sh", str(sp)], env=env, capture_output=True, text=True)
        f = t / "fake"
        rd = lambda n: (f / n).read_bytes() if (f / n).exists() else None
        return {"rc": p.returncode, "out": p.stdout + p.stderr, "called": (f / "called").exists(),
                "argv": (rd("argv") or b"").decode(), "stdin": (rd("stdin") or b"").decode(), "msg": rd("msg.eml"),
                "logs": logs}


def verdict(script, base=BASE):
    bad = []
    r = run(script)
    if r["rc"] != 0 or not r["called"]:
        return [f"opted-in DAG not mailed (rc {r['rc']}): {r['out'][-200:]}"]
    argv = r["argv"].splitlines()
    if SECRET in r["argv"] or "s3cr" in r["argv"]:
        bad.append("the password is in curl's argv")
    if f'user = "no-reply@diegonmarcos.com:{SECRET.replace(chr(92), chr(92)*2).replace(chr(34), chr(92)+chr(34))}"' not in r["stdin"]:
        bad.append("curl did not get the escaped credential on stdin")
    if "-K" not in argv or argv[argv.index("-K") + 1] != "-":
        bad.append("curl does not read its config from stdin (-K -)")
    if "smtp://maddy.mesh.diegonmarcos.com:587" not in argv:
        bad.append("not maddy's mesh name on :587")
    if "--ssl-reqd" not in argv:
        bad.append("STARTTLS is not required (--ssl-reqd)")
    if any(a in ("-k", "--insecure") for a in argv):
        bad.append("certificate verification is off")
    if "AUTH=PLAIN" not in argv:
        bad.append("not AUTH PLAIN")
    if "--crlf" not in argv:
        bad.append("no --crlf: bare LF line ends")
    raw = r["msg"] or b""
    lines = raw.split(b"\n")
    if any(len(l) > 998 for l in lines):
        bad.append("a line over 998 octets")
    msg = email.message_from_bytes(raw, policy=email.policy.default)
    if msg["Subject"] != "[Dagu FAIL] health_demo (failed)" or msg["From"] != "no-reply@diegonmarcos.com" \
            or msg["To"] != "me@diegonmarcos.com":
        bad.append(f"headers wrong: {msg['Subject']!r} {msg['From']!r} {msg['To']!r}")
    # #2315 the sender's own HTTPS one-click header, so OCI adds none of its own and can suppress nobody
    if not (msg["List-Unsubscribe"] or "").startswith("<https://") or msg["List-Unsubscribe-Post"] != "List-Unsubscribe=One-Click":
        bad.append("no own HTTPS List-Unsubscribe header: OCI adds its suppressing one")
    parts = [p for p in msg.walk() if not p.is_multipart()]
    for p in parts:
        if p["Content-Transfer-Encoding"] != "base64":
            bad.append("a part is not base64")
        payload = p.get_payload(decode=False).strip("\n").split("\n")
        if any(len(l) > 76 for l in payload):
            bad.append("a base64 line over 76")
            break
    got = {p.get_filename(): p.get_payload(decode=True).decode() for p in parts if p.get_filename()}
    if got != {os.path.basename(k): v for k, v in r["logs"].items()}:
        bad.append(f"attachments differ from the run's logs: {sorted(got)}")
    if not parts or "DAG: health_demo" not in parts[0].get_payload(decode=True).decode():
        bad.append("the body does not name the DAG")
    # opt-in
    r = run(script, opt_in="false")
    if r["called"] or r["rc"] != 0:
        bad.append("a DAG without mail_on.failure was mailed (or failed)")
    r = run(script, dag_file=False)
    if not r["called"]:
        bad.append("a DAG whose file is not found was silenced")
    # header injection
    r = run(script, name="health_demo\nBcc: evil@example.com", dag_file=False)
    m = email.message_from_bytes(r["msg"] or b"", policy=email.policy.default)
    if m["Bcc"] is not None or "\n" in (m["Subject"] or ""):
        bad.append("a newline in the DAG name injects a header")
    # credential missing
    r = run(script, password=None)
    if r["rc"] == 0 or r["called"]:
        bad.append("an unset password did not fail closed")
    # failed send
    r = run(script, rc=67)
    if r["rc"] == 0:
        bad.append("a failed send exits 0")
    # cap
    r = run(script, cap=50)
    m = email.message_from_bytes(r["msg"] or b"", policy=email.policy.default)
    ps = [p for p in m.walk() if not p.is_multipart()]
    if any(p.get_filename() == "dag.log" for p in ps) or not ps or "Not attached" not in ps[0].get_payload(decode=True).decode():
        bad.append("the attachment cap neither drops the oversized log nor notes it")
    # template wiring
    h = re.search(r"^handler_on:\n  failure:\n    command: \|\n((?:      .*\n|\n)+)", base, re.M)
    body = h.group(1) if h else ""
    if "/var/lib/dagu/dags/lib/mail-failure.sh" not in body:
        bad.append("base.yaml's failure handler does not run mail-failure.sh")
    elif body.index("mail-failure.sh") < body.find("ci_dagu"):
        bad.append("mail-failure.sh runs before the ntfy post")
    elif re.search(r"mail-failure\.sh[^\n]*\|\|", body):
        bad.append("the mail step's failure is swallowed")
    return bad


bad = verdict(SCRIPT)
if bad:
    sys.exit("FAIL: " + "; ".join(bad))
MUTANTS = [
    ("OCI's unsubscribe left in", SCRIPT.replace("'List-Unsubscribe: <%s>", "'X-Unused: <%s>"), BASE),
    ("unwrapped base64", SCRIPT.replace("base64 -w 76", "base64 -w 0"), BASE),
    ("STARTTLS optional", SCRIPT.replace("--ssl-reqd ", ""), BASE),
    ("insecure", SCRIPT.replace("--ssl-reqd ", "--ssl-reqd -k "), BASE),
    ("password in argv", SCRIPT.replace('--url "$SMTP_URL"', '--user "$FROM:$MADDY_NOREPLY_PASSWORD" --url "$SMTP_URL"'), BASE),
    ("implicit-TLS port", SCRIPT.replace(":587}", ":465}"), BASE),
    ("opt-in ignored", SCRIPT.replace("exit 0\n    fi\nfi", ":\n    fi\nfi"), BASE),
    ("missing file silenced", SCRIPT.replace('&& [ -f "$dag_file" ]; then', '; then [ -f "$dag_file" ] || exit 0;'), BASE),
    ("header injection", SCRIPT.replace("clean() { printf '%s' \"$1\" | tr -d '\\r\\n' | sed 's/[^ -~]/?/g'; }",
                                        "clean() { printf '%s' \"$1\"; }"), BASE),
    ("unset password sends", SCRIPT.replace("exit 1\nfi\n\ntmp=", "true\nfi\n\ntmp=", 1), BASE),
    ("failed send exits 0", SCRIPT.replace('exit "$rc"', "exit 0"), BASE),
    ("no cap", SCRIPT.replace('-gt "$MAX_ATTACH_BYTES"', "-lt 0"), BASE),
    ("no crlf", SCRIPT.replace("--crlf ", ""), BASE),
    ("step logs left out", SCRIPT.replace("-maxdepth 2", "-maxdepth 1"), BASE),
    ("handler drops the mail", SCRIPT, BASE.replace("      /bin/sh /var/lib/dagu/dags/lib/mail-failure.sh\n", "")),
    ("handler swallows the mail failure", SCRIPT, BASE.replace("lib/mail-failure.sh\n", "lib/mail-failure.sh || true\n")),
]
for name, s, b in MUTANTS:
    if s == SCRIPT and b == BASE:
        sys.exit(f"FAIL: mutant did not apply: {name}")
    if not verdict(s, b):
        sys.exit(f"FAIL: mutant survived: {name}")
print(f"ok   mail-failure.sh: opt-in, :587 STARTTLS verified, credential on stdin, 76-col base64, logs attached, "
      f"fail-closed; {len(MUTANTS)} mutants red")
