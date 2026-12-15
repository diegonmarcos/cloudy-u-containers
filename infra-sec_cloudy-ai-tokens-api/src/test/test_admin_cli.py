"""admin_cli: mint / which / revoke-others / status through the same Store, audited, values never leaked."""
import base64
import io
import json
import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "code"))
import main as engine  # noqa: E402
import admin_cli  # noqa: E402

KEY = base64.urlsafe_b64encode(b"k" * 32).decode()
NOW = 1_800_000_000
MINT = ["mint", "--name", "router-bearer", "--audience", "c3-pvt.example.com", "--scopes", "mcp:router",
        "--ttl-days", "90", "--actor", "ci:1"]


@pytest.fixture()
def store(tmp_path):
    return engine.Store(str(tmp_path / "t.sqlite3"), engine.Vault(KEY))


def run(capsys, argv, store, stdin=""):
    sys.stdin = io.StringIO(stdin)
    rc = admin_cli.main(argv, store=store, now=NOW)
    out = capsys.readouterr()
    return rc, out.out, out.err


def test_mint_returns_ft_value_once_and_it_verifies(capsys, store):
    rc, out, _ = run(capsys, MINT, store)
    d = json.loads(out)
    assert rc == 0 and d["value"].startswith("ft_") and d["expires_at"] == NOW + 90 * 86400
    row = store.by_index(d["value"])
    assert row["id"] == d["id"] and engine.status_of(row, NOW) == "active"
    assert json.loads(row["scopes"]) == ["mcp:router"] and row["created_by"] == "ci:1"
    audit = [dict(r) for r in store.audit_rows(10)]
    assert audit[0]["action"] == "generate" and audit[0]["actor"] == "ci:1"
    assert d["value"] not in json.dumps(audit)


@pytest.mark.parametrize("bad", [["--audience", "*"], ["--audience", "a.example.com,*"],
                                 ["--scopes", "tokens:admin"], ["--scopes", "mcp:router tokens:admin"],
                                 ["--ttl-days", "0"], ["--ttl-days", "4000"], ["--name", " "]])
def test_mint_refuses_wildcards_admin_and_bad_ttl(capsys, store, bad):
    argv = list(MINT)
    for i in range(0, len(bad), 2):
        argv[argv.index(bad[i]) + 1] = bad[i + 1]
    rc, out, err = run(capsys, argv, store)
    assert rc == 2 and out == "" and err.startswith("admin_cli:") and store.all() == []


def test_which_reports_name_and_status_never_the_value(capsys, store):
    v = json.loads(run(capsys, MINT, store)[1])
    rc, out, _ = run(capsys, ["which"], store, stdin=v["value"] + "\n")
    d = json.loads(out)
    assert d == {"id": v["id"], "name": "router-bearer", "status": "active"} and v["value"] not in out
    assert json.loads(run(capsys, ["which"], store, stdin="ft_unknown")[1])["status"] == "unknown"
    store.revoke(v["id"], NOW)
    assert json.loads(run(capsys, ["which"], store, stdin=v["value"])[1])["status"] == "revoked"


def test_revoke_others_keeps_exactly_one_active(capsys, store):
    a = json.loads(run(capsys, MINT, store)[1])
    b = json.loads(run(capsys, MINT, store)[1])
    other = json.loads(run(capsys, ["mint", "--name", "x", "--audience", "h.example.com", "--scopes", "s",
                                    "--ttl-days", "5", "--actor", "ci:1"], store)[1])
    rc, out, _ = run(capsys, ["revoke-others", "--name", "router-bearer", "--keep-id", b["id"], "--actor", "ci:2"], store)
    assert rc == 0 and json.loads(out) == {"kept": b["id"], "revoked": [a["id"]]}
    assert engine.status_of(store.get(a["id"]), NOW) == "revoked"
    assert engine.status_of(store.get(b["id"]), NOW) == "active"
    assert engine.status_of(store.get(other["id"]), NOW) == "active"
    st = json.loads(run(capsys, ["status", "--name", "router-bearer"], store)[1])["tokens"]
    assert sorted(t["status"] for t in st) == ["active", "revoked"]
    assert "value" not in json.dumps(st)


def test_revoke_others_refuses_a_keep_id_that_is_not_active_of_that_name(capsys, store):
    a = json.loads(run(capsys, MINT, store)[1])
    rc, _, err = run(capsys, ["revoke-others", "--name", "other", "--keep-id", a["id"], "--actor", "ci"], store)
    assert rc == 2 and engine.status_of(store.get(a["id"]), NOW) == "active"
    rc, _, _ = run(capsys, ["revoke-others", "--name", "router-bearer", "--keep-id", "tk_nope", "--actor", "ci"], store)
    assert rc == 2
