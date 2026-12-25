#!/usr/bin/env python3
"""#2258 #2269: Dagu's failure mail goes through maddy's mesh-only STARTTLS submission port with AUTH PLAIN and the
certificate verified. lib/mail-failure.sh must name maddy's declared mesh dns and its :587 port and weaken no TLS. It
logs in as maddy's no-reply account with maddy's own password: imported from maddy's secrets (secrets_from), never a
second copy in Dagu's file, declared under base.yaml `secrets:` and passed through to the run. base.yaml has no smtp
block: Dagu's own mailer needs SASL LOGIN, which maddy does not offer (send_behaviour: test_mail-failure.py)."""
import json, pathlib, re, sys

ROOT = pathlib.Path(__file__).resolve().parents[3]
maddy = json.loads((ROOT / "user-comm_tools-maddy/build.json").read_text())
dagu = json.loads((ROOT / "infra-obs_dagu/build.json").read_text())
tpl = (ROOT / "infra-obs_dagu/src/templates/base.yaml.tpl").read_text()
compose = (ROOT / "infra-obs_dagu/src/compose.nix").read_text()
sender = (ROOT / "infra-obs_dagu/src/dags/lib/mail-failure.sh").read_text()
NOREPLY = maddy["users"]["noreply"]
INSECURE = re.compile(r"--insecure|(?<![\w-])-k(?![\w-])")


def imported_as(build):
    """The name Dagu imports maddy's no-reply password under, or None."""
    for imp in build.get("secrets_from", []):
        if imp.get("service") == "user-comm_tools-maddy" and NOREPLY["pass_env"] in imp.get("keys", {}):
            return imp["keys"][NOREPLY["pass_env"]]
    return None


def passed_through(nix, name):
    """A scheduled run sees only the container variables in compose.nix stepEnv (DAGU_ENV_PASSTHROUGH)."""
    env = re.search(r"stepEnv = \[(.*?)\];", nix, re.S)
    return bool(env) and f'"{name}"' in re.sub(r"#.*", "", env.group(1))


def env_secret(text, name):
    """A top-level `secrets:` entry {name, provider: env, key} for name."""
    block = re.search(r"^secrets:\n((?:[ \t]+.*\n)+)", text, re.M)
    want = f"- name: {name}\n    provider: env\n    key: {name}\n"
    return bool(block) and want in block.group(1)


def check(script, text=tpl, build=dagu, nix=compose):
    code = "".join(l for l in script.splitlines(True) if not l.lstrip().startswith("#"))
    url = re.search(r"SMTP_URL=\$\{MAIL_FAILURE_SMTP_URL:-([^}]*)\}", code)
    if not url or url.group(1) != f"smtp://{maddy['dns']}:587":
        return f"the sender does not use smtp://{maddy['dns']}:587"
    if "--ssl-reqd" not in code or "AUTH=PLAIN" not in code or INSECURE.search(code):
        return "the sender weakens TLS or does not use AUTH PLAIN"
    user = re.search(r"^FROM=(\S+)$", code, re.M)
    if not user or user.group(1).split("@")[0] != NOREPLY["name"]:
        return f"the sender does not log in as maddy's {NOREPLY['name']!r} account"
    name = imported_as(build)
    if not name:
        return f"Dagu does not import maddy's {NOREPLY['pass_env']} (secrets_from user-comm_tools-maddy)"
    if "$" + name not in code:
        return f"the sender does not use the imported ${name}"
    if not env_secret(text, name):
        return f"base.yaml declares no `secrets:` env entry for {name}"
    if not passed_through(nix, name):
        return f"{name} is not in compose.nix stepEnv: a scheduled run would not see it"
    if re.search(r"^smtp:", text, re.M):
        return "base.yaml has an smtp block: Dagu's own mailer cannot log in to a PLAIN-only maddy"
    return None


if not any(p["port"] == 587 for p in maddy["containers"]["app"]["extra_ports"]):
    sys.exit("FAIL: maddy declares no :587 listener")
err = check(sender)
if err:
    sys.exit(f"FAIL: {err}")
as_name = imported_as(dagu)
MUTANTS = {
    "ip host": {"script": sender.replace(maddy["dns"], "10.0.0.3")},
    "implicit TLS port": {"script": sender.replace(":587}", ":465}")},
    "skip verify": {"script": sender.replace("--ssl-reqd ", "--ssl-reqd -k ")},
    "TLS optional": {"script": sender.replace("--ssl-reqd ", "")},
    "LOGIN": {"script": sender.replace("AUTH=PLAIN", "AUTH=LOGIN")},
    "another password": {"script": sender.replace("$" + as_name, "$OTHER_PASSWORD")},
    "import dropped": {"script": sender, "build": {**dagu, "secrets_from": [
        i for i in dagu.get("secrets_from", []) if i.get("service") != "user-comm_tools-maddy"]}},
    "secrets entry dropped": {"script": sender, "text": re.sub(r"^secrets:\n(?:[ \t]+.*\n)+", "", tpl, flags=re.M)},
    "passthrough dropped": {"script": sender, "nix": compose.replace(f'"{as_name}"', '"DROPPED_FROM_STEPENV"')},
    "smtp block back": {"script": sender, "text": tpl + "smtp:\n  host: x\n"},
}
for name, kw in MUTANTS.items():
    if kw == {"script": sender}:
        sys.exit(f"FAIL: mutant did not apply: {name}")
    if check(**kw) is None:
        sys.exit(f"FAIL: mutant survived: {name}")
print(f"ok   dagu failure mail: {maddy['dns']}:587 AUTH PLAIN as {NOREPLY['name']} with maddy's password (${as_name}), "
      f"no native smtp block; {len(MUTANTS)} mutants red")
