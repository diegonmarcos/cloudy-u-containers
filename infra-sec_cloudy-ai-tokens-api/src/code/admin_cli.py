#!/usr/bin/env python3
"""
tokens-api admin path for CI (#2057, #1885). Runs INSIDE the engine container over the fleet SSH key;
the HTTP owner API needs the owner's session or an admin token that CI never holds.

Uses the same Store, Vault and audit trail as the HTTP API (actor "ci:<run>").

  mint --name N --audience A --scopes S --ttl-days D --actor X   -> JSON incl. the value (stdout, once)
  which                          (value on stdin)                -> JSON id/name/status, NEVER the value
  revoke-others --name N --keep-id ID --actor X                  -> revokes every other active token of N
  status --name N                                                -> JSON list of id/name/status (no values)

mint refuses '*' audiences and the tokens:admin scope.
"""
import argparse
import base64
import json
import os
import secrets
import sys
import time

import main as engine


def _store():
    vault = engine.Vault(os.environ["TOKENS_FLEET_KEY"])
    return engine.Store(os.environ.get("DB_PATH", "/data/tokens.sqlite3"), vault)


def cmd_mint(store, a, now):
    aud = engine._norm_audience(a.audience)
    if any(x in ("*", "") for x in aud.split(",")):
        raise ValueError("a '*' audience is refused for CI-minted tokens")
    scopes = engine._norm_scopes(a.scopes)
    if engine.ADMIN_SCOPE in scopes:
        raise ValueError("the %s scope is refused for CI-minted tokens" % engine.ADMIN_SCOPE)
    name = a.name.strip()
    if not 1 <= len(name) <= 80:
        raise ValueError("name required (1-80 chars)")
    if not 1 <= a.ttl_days <= 3650:
        raise ValueError("ttl-days must be 1-3650")
    exp = now + a.ttl_days * 86400
    value = engine.PREFIX + base64.urlsafe_b64encode(secrets.token_bytes(32)).decode().rstrip("=")
    tid = store.insert(name=name, kind="fleet", audience=aud, scopes=scopes, subject="", expires_at=exp,
                       created_by=a.actor, source="generated", value=value)
    store.audit(a.actor, "generate", tid, name, "audience=%s scopes=%s (admin_cli)" % (aud, ",".join(scopes)))
    return {"id": tid, "name": name, "audience": aud, "scopes": scopes, "expires_at": exp, "value": value}


def cmd_which(store, a, now):
    value = sys.stdin.read().strip()
    row = store.by_index(value) if value else None
    if row is None:
        return {"id": "", "name": "", "status": "unknown"}
    return {"id": row["id"], "name": row["name"], "status": engine.status_of(row, now)}


def cmd_revoke_others(store, a, now):
    keep = store.get(a.keep_id)
    if keep is None or keep["name"] != a.name or engine.status_of(keep, now) != "active":
        raise ValueError("--keep-id must be an active token of that name")
    revoked = []
    for r in store.all():
        if r["name"] == a.name and r["id"] != a.keep_id and engine.status_of(r, now) == "active":
            if store.revoke(r["id"], now):
                store.audit(a.actor, "revoke", r["id"], r["name"], "revoke-others (admin_cli)")
                revoked.append(r["id"])
    return {"kept": a.keep_id, "revoked": revoked}


def cmd_status(store, a, now):
    return {"tokens": [{"id": r["id"], "name": r["name"], "status": engine.status_of(r, now),
                        "expires_at": r["expires_at"]} for r in store.all() if r["name"] == a.name]}


def main(argv=None, store=None, now=None):
    p = argparse.ArgumentParser(prog="admin_cli")
    sub = p.add_subparsers(dest="cmd", required=True)
    m = sub.add_parser("mint")
    m.add_argument("--name", required=True)
    m.add_argument("--audience", required=True)
    m.add_argument("--scopes", required=True)
    m.add_argument("--ttl-days", type=int, required=True)
    m.add_argument("--actor", required=True)
    sub.add_parser("which")
    r = sub.add_parser("revoke-others")
    r.add_argument("--name", required=True)
    r.add_argument("--keep-id", required=True)
    r.add_argument("--actor", required=True)
    s = sub.add_parser("status")
    s.add_argument("--name", required=True)
    a = p.parse_args(argv)
    fn = {"mint": cmd_mint, "which": cmd_which, "revoke-others": cmd_revoke_others, "status": cmd_status}[a.cmd]
    try:
        out = fn(store or _store(), a, int(now if now is not None else time.time()))
    except ValueError as e:
        print("admin_cli: %s" % e, file=sys.stderr)
        return 2
    print(json.dumps(out))
    return 0


if __name__ == "__main__":
    sys.exit(main())
