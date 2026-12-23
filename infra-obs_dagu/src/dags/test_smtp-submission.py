#!/usr/bin/env python3
"""#2258: Dagu sends mail through maddy's mesh-only STARTTLS submission port, with the certificate verified.
base.yaml.tpl's smtp block must name maddy's declared mesh dns and its :587 port and carry no option that weakens TLS.
It logs in as maddy's no-reply account with maddy's own password: imported from maddy's secrets (secrets_from), never a
second copy in Dagu's file. Dagu 2.5.0 expands smtp fields only from DAG env and `secrets:`, never from the container
environment (a bare $VAR was sent literally: 535 Invalid credentials), so base.yaml must declare it as an env secret."""
import json, pathlib, re, sys

ROOT = pathlib.Path(__file__).resolve().parents[3]
maddy = json.loads((ROOT / "user-comm_tools-maddy/build.json").read_text())
dagu = json.loads((ROOT / "infra-obs_dagu/build.json").read_text())
tpl = (ROOT / "infra-obs_dagu/src/templates/base.yaml.tpl").read_text()
compose = (ROOT / "infra-obs_dagu/src/compose.nix").read_text()
NOREPLY = maddy["users"]["noreply"]
INSECURE = re.compile(r"skip_?verify|insecure|no_?tls|starttls:\s*(no|false)", re.I)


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
    if not block:
        return False
    for item in re.split(r"^  - ", block.group(1), flags=re.M)[1:]:
        kv = dict(re.findall(r"^\s*(\w+):\s*\"?([^\"\n]*?)\"?\s*$", "name: " + item.split("name:", 1)[-1] if "name:" in item else item, re.M))
        if kv.get("name") == name and kv.get("provider") == "env" and kv.get("key") == name:
            return True
    return False


def check(text, build, nix=compose):
    block = re.search(r"^smtp:\n((?:[ \t]+.*\n)+)", text, re.M)
    if not block:
        return "no smtp block"
    conf = "".join(l for l in block.group(1).splitlines(True) if not l.lstrip().startswith("#"))
    keys = dict(re.findall(r'^  (\w+):\s*"?([^"\n]*)"?\s*$', conf, re.M))
    if keys.get("host") != maddy["dns"]:
        return f"host is {keys.get('host')!r}, not maddy's mesh name {maddy['dns']!r}"
    if keys.get("port") != "587":
        return f"port is {keys.get('port')!r}, not 587"
    if INSECURE.search(conf):
        return "the smtp block weakens TLS"
    if keys.get("username", "").split("@")[0] != NOREPLY["name"]:
        return f"username is {keys.get('username')!r}, not maddy's {NOREPLY['name']!r} account"
    name = imported_as(build)
    if not name:
        return f"Dagu does not import maddy's {NOREPLY['pass_env']} (secrets_from user-comm_tools-maddy)"
    if keys.get("password") != "$" + name:
        return f"password is {keys.get('password')!r}, not the imported ${name}"
    if not env_secret(text, name):
        return f"base.yaml declares no `secrets:` env entry for {name}: Dagu would send the literal ${name}"
    if not passed_through(nix, name):
        return f"{name} is not in compose.nix stepEnv: a scheduled run would expand it to nothing"
    return None


if not any(p["port"] == 587 for p in maddy["containers"]["app"]["extra_ports"]):
    sys.exit("FAIL: maddy declares no :587 listener")
err = check(tpl, dagu)
if err:
    sys.exit(f"FAIL: {err}")
for name, old, new in (("ip host", f"host: {maddy['dns']}", "host: 10.0.0.3"),
                       ("implicit TLS port", 'port: "587"', 'port: "465"'),
                       ("skip verify", 'port: "587"\n', 'port: "587"\n  tls_skip_verify: true\n')):
    mutant = tpl.replace(old, new)
    if mutant == tpl:
        sys.exit(f"FAIL: mutant did not apply: {name}")
    if check(mutant, dagu) is None:
        sys.exit(f"FAIL: mutant survived: {name}")
as_name = imported_as(dagu)
own_copy = re.sub(r'password: "\$\w+"', 'password: "$NOREPLY_PASSWORD"', tpl)
if own_copy == tpl or check(own_copy, dagu) is None:
    sys.exit("FAIL: mutant survived: Dagu's own password copy")
no_import = {**dagu, "secrets_from": [i for i in dagu.get("secrets_from", []) if i.get("service") != "user-comm_tools-maddy"]}
if check(tpl, no_import) is None:
    sys.exit("FAIL: mutant survived: import dropped")
no_secret = re.sub(r"^secrets:\n(?:[ \t]+.*\n)+", "", tpl, flags=re.M)
if no_secret == tpl or check(no_secret, dagu) is None:
    sys.exit("FAIL: mutant survived: secrets entry dropped")
wrong_provider = tpl.replace("    provider: env\n", "    provider: file\n", 1)
if wrong_provider == tpl or check(wrong_provider, dagu) is None:
    sys.exit("FAIL: mutant survived: secrets provider not env")
dropped = compose.replace(f'"{as_name}"', '"DROPPED_FROM_STEPENV"')
if dropped == compose or check(tpl, dagu, dropped) is None:
    sys.exit("FAIL: mutant survived: passthrough dropped")
print(f"ok   dagu smtp: {maddy['dns']}:587 as {NOREPLY['name']} with maddy's password (${as_name}), "
      "declared as an env secret and passed through, no TLS-weakening option; 8 mutants red")
