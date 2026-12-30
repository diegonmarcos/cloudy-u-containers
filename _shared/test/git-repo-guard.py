#!/usr/bin/env python3
"""#2483: fail when a running container holds a .git directory outside Gitea. Judges git-repo-scan.sh output on stdin
(one VM per run); allowances are git-repo-allow.json. --self-test proves each rule with a case and a mutant."""
import fnmatch, json, pathlib, sys

ALLOW = json.loads(pathlib.Path(__file__).with_name("git-repo-allow.json").read_text())["mounts"]


def judge(text, allow):
    bad, scanned = [], None
    for line in text.splitlines():
        f = line.split("\t")
        if f[0] == "scanned":
            scanned = int(f[1])
        elif f[0] == "error":
            bad.append(f"{f[1]}: could not be scanned ({f[2]})")
        elif f[0] in ("layer", "mount"):
            if f[1].startswith("gitea"):
                continue
            if f[0] == "layer":
                bad.append(f"{f[1]}: .git inside the container filesystem at {f[2]}")
            elif not any(fnmatch.fnmatchcase(f[2], pattern) for pattern in allow):
                bad.append(f"{f[1]}: .git in the undeclared mount {f[2]} at {f[3]}")
    if not scanned:
        bad.append("the scan reported no container: it did not run")
    return bad


def self_test():
    ok = "mount\tagent\tcloud-git-tree\t/r/.git\nlayer\tgitea\t/data/r/.git\nscanned\t3\n"
    cases = {
        "declared mount and gitea pass": (ok, ALLOW, False),
        "clone in a container layer": ("layer\tweb\t/app/.git\nscanned\t1\n", ALLOW, True),
        "clone in an undeclared volume": ("mount\tweb\tweb_data\t/x/.git\nscanned\t1\n", ALLOW, True),
        "failed scan": ("error\tweb\ttimeout\nscanned\t1\n", ALLOW, True),
        "empty scan": ("", ALLOW, True),
        "mutant: allowance removed": (ok, {k: v for k, v in ALLOW.items() if k != "cloud-git-tree"}, True),
    }
    failed = [name for name, (text, allow, red) in cases.items() if bool(judge(text, allow)) != red]
    print("git-repo-guard self-test:", f"FAIL {failed}" if failed else f"{len(cases)} cases pass")
    return 1 if failed else 0


if __name__ == "__main__":
    if "--self-test" in sys.argv:
        sys.exit(self_test())
    problems = judge(sys.stdin.read(), ALLOW)
    for p in problems:
        print(f"::error::{p}")
    if not problems:
        print("no .git directory outside Gitea and the declared mounts")
    sys.exit(1 if problems else 0)
