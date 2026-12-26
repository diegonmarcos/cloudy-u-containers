#!/usr/bin/env python3
"""Planted mutants (#2339 #2405): each breaks one behaviour in the plugin source; the test named beside it must go RED. A mutant that
stays green, or whose text is no longer in the source, fails the run. `unit`: jest and go. `e2e`: rebuild, upload to the running
throwaway server, run the named Playwright test; afterwards the real bundle is uploaded again and the same tests must be green."""
import json, os, pathlib, subprocess, sys, urllib.request

E2E = pathlib.Path(__file__).resolve().parent
PLUGIN = E2E.parent / "arm64" / "cloud-chat-ui"
WEB = PLUGIN / "webapp"
MM = "http://localhost:8065/api/v4"
JEST = "npx jest test/{}.test.ts"

UNIT = [  # (file under the plugin, find, replace, directory, test command)
    ("webapp/src/lib/grouped.ts", "...made, ", "", WEB, JEST.format("unread")),
    ("webapp/src/lib/unread.ts", "group.count += count;", "group.count = count;", WEB, JEST.format("unread")),
    ("webapp/src/lib/unread.ts", "c.mutedIds?.has(ch.id) ?", "!ch.id ?", WEB, JEST.format("unread")),
    ("webapp/src/lib/servers.ts", "if (answers.includes(true)) {", "if (answers.length) {", WEB, JEST.format("servers")),
    ("webapp/src/lib/servers.ts", "[s.mesh, s.public]", "[s.public, s.mesh]", WEB, JEST.format("servers")),
    ("webapp/src/lib/group.ts", "return a.pin ? -1 : 1;", "return a.pin ? 1 : -1;", WEB, JEST.format("group")),
    ("webapp/src/lib/poll.ts", "(poll.votes[String(i)] || []).length", "0", WEB, JEST.format("poll")),
    ("webapp/src/lib/checklist.ts", "list.tasks.filter((t) => t.doneBy).length", "list.tasks.length", WEB, JEST.format("checklist")),
    ("webapp/src/ui/menu.tsx", "window.history.back();", "", WEB, JEST.format("menu")),
    ("webapp/src/lib/model.ts", "crt ? (t.root || 0)", "!crt ? (t.root || 0)", WEB, JEST.format("view")),
    ("webapp/src/ui/overlay.tsx", "window.addEventListener('popstate', () => setTimeout(then), {once: true});", "then();", WEB, JEST.format("overlay")),
    ("webapp/src/ui/overlay.tsx", "stack.filter((p) => open.includes(p.key))", "stack.slice(0, open.length)", WEB, JEST.format("overlay")),
    ("webapp/src/lib/theme.ts", "!keys.some(", "keys.some(", WEB, JEST.format("dark")),
    ("webapp/src/lib/info.ts", "category2: labels[1] || ''", "category2: labels[0] || ''", WEB, JEST.format("dark")),
    ("webapp/src/lib/unread.ts", "project.count += g.count;", "project.count = g.count;", WEB, JEST.format("dark")),
    ("server/plugin.go", "kind = pollType", "kind = checklistType", PLUGIN / "server", "go test ./..."),
]

E2E_MUTANTS = [  # (file, find, replace, playwright -g)
    ("webapp/src/ui/pages.tsx", "data-status={state}", "data-status='up'", "stops answering"),
    ("webapp/src/ui/shell.ts", "store([...all.filter((s) => s.id !== next.id), next]);", "store(all);", "edits persist"),
    ("webapp/src/ui/pages.tsx", "data-count={count}", "data-count={count + 1}", "Stats chart"),
    ("webapp/src/index.tsx", "savePref(store, 'theme', '', JSON.stringify(ONYX));", "", "dark by default"),
    ("webapp/src/index.tsx", "if (state === 'channel-info') {", "if (!state) {", "stock Channel Info"),
    ("webapp/src/ui/account.tsx", "<Stats store={store}/>", "", "account menu"),
    ("webapp/src/ui/groups.tsx", "Promise.all(ids.map(", "Promise.all(ids.slice(0, 1).map(", "group rail"),
    ("webapp/src/ui/menu.tsx", "if (e.target === e.currentTarget && down.current) {", "if (down.current && !e) {", "right-click menu"),
]


def run(cmd, cwd):
    r = subprocess.run(cmd, shell=True, cwd=cwd, capture_output=True, text=True)
    return r.returncode, r.stdout + r.stderr


def mutate(path, find, replace):
    f = PLUGIN / path
    text = f.read_text()
    if text.count(find) != 1:
        raise SystemExit(f"mutant no longer applies ({text.count(find)} matches): {path}: {find!r}")
    f.write_text(text.replace(find, replace))
    return f, text


def request(path, token=None, data=None, headers=None):
    h = dict(headers or {})
    if token:
        h["Authorization"] = f"Bearer {token}"
    return urllib.request.urlopen(urllib.request.Request(MM + path, data=data, headers=h, method="POST"), timeout=120)


def deploy():
    code, out = run("npm run build && cd .. && ./build.sh pack", WEB)
    if code:
        raise SystemExit("the mutant does not build (that proves nothing):\n" + out[-2000:])
    token = request("/users/login", data=json.dumps({"login_id": "admin", "password": "Test-Passw0rd-1"}).encode()).headers["Token"]
    bundle = (PLUGIN / "out" / "cloud-chat-ui.tar.gz").read_bytes()
    b = "c3mutant"
    body = (f"--{b}\r\nContent-Disposition: form-data; name=\"force\"\r\n\r\ntrue\r\n--{b}\r\nContent-Disposition: form-data; "
            "name=\"plugin\"; filename=\"p.tar.gz\"\r\nContent-Type: application/gzip\r\n\r\n").encode() + bundle + f"\r\n--{b}--\r\n".encode()
    request("/plugins", token, body, {"Content-Type": f"multipart/form-data; boundary={b}"})
    request("/plugins/cloud-chat-ui/enable", token, b"")


def main(kind):
    survived = []
    if kind == "unit":
        for path, find, replace, cwd, test in UNIT:
            f, original = mutate(path, find, replace)
            try:
                code, _ = run(test, cwd)
            finally:
                f.write_text(original)
            print(f"{'RED  ' if code else 'GREEN'} {path}: {find!r} -> {replace!r}  [{test}]", flush=True)
            if not code:
                survived.append(path)
    else:
        for path, find, replace, grep in E2E_MUTANTS:
            f, original = mutate(path, find, replace)
            try:
                deploy()
                code, out = run(f"npx playwright test chat-ui.spec.mjs pages.spec.mjs zz-account.spec.mjs -g '{grep}' --output=mutant-results", E2E)
            finally:
                f.write_text(original)
            # red must be a failed test, not an empty selection or a broken server
            red = code != 0 and " failed" in out
            print(f"{'RED  ' if red else 'GREEN'} {path}: {find!r} -> {replace!r}  [-g {grep}]", flush=True)
            if not red:
                survived.append(f"{path} [{grep}]")
                print(out[-1500:])
        deploy()
        greps = "|".join(m[3] for m in E2E_MUTANTS)
        code, out = run(f"npx playwright test chat-ui.spec.mjs pages.spec.mjs zz-account.spec.mjs -g '{greps}' --output=mutant-results", E2E)
        print(f"{'GREEN' if not code else 'RED  '} the same tests on the real bundle again")
        if code:
            print(out[-3000:])
            survived.append("control run")
    if survived:
        raise SystemExit(f"mutants not killed: {survived}")


if __name__ == "__main__":
    main(sys.argv[1])
