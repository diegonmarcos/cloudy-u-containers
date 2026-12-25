#!/usr/bin/env python3
"""#2315 the daily report mail carries the owner note "never tap Unsubscribe", once, without losing any of the report.
Runs send.sh with a fake curl that keeps the message. Mutant without the note is red. Run: python3 test-unsubscribe-note.py"""
import email, email.policy, os, pathlib, subprocess, sys, tempfile

SEND = pathlib.Path(__file__).resolve().parent / "src/cloud-health-full-daily/src/send.sh"
NOTE = "never tap Unsubscribe"


def body(script, html):
    with tempfile.TemporaryDirectory() as t:
        t = pathlib.Path(t)
        (t / "send.sh").write_text(script)
        (t / "r.html").write_text(html)
        (t / "curl").write_text('#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = -T ] && cp "$2" "$OUT"; shift; done\n')
        (t / "curl").chmod(0o755)
        env = dict(os.environ, PATH=f"{t}:{os.environ['PATH']}", OUT=str(t / "msg"), NOREPLY_PASSWORD="x",
                   MAIL_SUBMIT_PRIMARY="smtps://127.0.0.1:465", MAIL_SUBMIT_FALLBACK="smtps://127.0.0.1:2465")
        subprocess.run(["bash", str(t / "send.sh"), str(t / "r.html")], env=env, check=True, capture_output=True, timeout=60)
        msg = email.message_from_bytes((t / "msg").read_bytes(), policy=email.policy.default)
        return msg.get_payload(decode=True).decode()


def verdict(script):
    bad = []
    for html in ("<html><body><h1>report</h1></body></html>\n", "<h1>report</h1>\n"):
        got = body(script, html)
        if got.count(NOTE) != 1 or "<h1>report</h1>" not in got:
            bad.append(f"note or report missing for {html!r}: {got!r}")
        if "</body>" in html and NOTE in got and got.index(NOTE) > got.index("</body>"):
            bad.append("note after </body>")
    return bad


src = SEND.read_text()
bad = verdict(src)
if bad:
    sys.exit("FAIL: " + "; ".join(bad))
mutant = src.replace(NOTE, "")
if mutant == src or not verdict(mutant):
    sys.exit("FAIL: mutant without the note survived")
print("ok   the report mail carries the unsubscribe note once, the report is intact; mutant red")
