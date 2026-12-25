#!/usr/bin/env python3
"""Renders snippets/geo-restricted.html.tpl (#2401), the geo-fence 403 page, from layout.html plus the
declarations: _shared/geo-fence.json, _shared/fleet-addressing.json and the multi_sso hosts of
infra-sec_caddy/build.json. Never edit the .tpl by hand.

  python3 -I gen.py                write the page
  python3 -I gen.py --check        exit 1 if the committed page differs from a fresh render
  --fence FILE                     another geo-fence.json (the guard's mutation proof)
  --atlas FILE                     an already downloaded world-atlas tarball (checksum still verified)

The maps are dot matrices of world-atlas 2.0.2 (ISC, Natural Earth data), pinned by SHA-256 below."""
import argparse, hashlib, io, json, pathlib, re, sys, tarfile, urllib.request

ATLAS_URL = "https://registry.npmjs.org/world-atlas/-/world-atlas-2.0.2.tgz"
ATLAS_SHA256 = "032e7765f2ce00edaeafec23ff22bc3b77e42987c257da944cc585b452c05b97"

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[2]
OUT = HERE.parent / "snippets" / "geo-restricted.html.tpl"

# ISO 3166-1 alpha-2 -> numeric, for every code the fence may allow. An unmapped code is an error,
# so the green countries always equal allowed_countries. XK has no numeric code (matched by name).
ISO_NUM = dict(p.split(":") for p in """
AT:040 BE:056 BG:100 HR:191 CY:196 CZ:203 DK:208 EE:233 FI:246 FR:250 DE:276 GR:300 HU:348 IE:372 IT:380
LV:428 LT:440 LU:442 MT:470 NL:528 PL:616 PT:620 RO:642 SK:703 SI:705 ES:724 SE:752 IS:352 LI:438 NO:578
GB:826 GG:831 JE:832 IM:833 CH:756 AD:020 AL:008 AX:248 BA:070 FO:234 GI:292 MC:492 MD:498 ME:499 MK:807
RS:688 SJ:744 SM:674 UA:804 VA:336 US:840 CA:124
""".split())

# Chip groups (membership facts, not fence policy); any other allowed code lands in the "rest" chip.
EU27 = "AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE".split()
GROUPS = [["IS", "LI", "NO"], ["GB", "GG", "JE", "IM"], ["CH"]]
NAMES = {"RU": "Russia", "BY": "Belarus", "TR": "Turkey", "GE": "Georgia", "AM": "Armenia", "AZ": "Azerbaijan"}


def atlas(path):
    data = pathlib.Path(path).read_bytes() if path else urllib.request.urlopen(ATLAS_URL, timeout=60).read()
    if hashlib.sha256(data).hexdigest() != ATLAS_SHA256:
        sys.exit("world-atlas tarball checksum differs from the pinned one")
    with tarfile.open(fileobj=io.BytesIO(data)) as tar:  # read in memory, nothing is extracted
        return {n: json.load(tar.extractfile(f"package/countries-{n}.json")) for n in ("110m", "50m")}


def inside(x, y, r):
    c = False
    for i in range(len(r)):
        x1, y1 = r[i]; x2, y2 = r[i - 1]
        if (y1 > y) != (y2 > y) and x < (x2 - x1) * (y - y1) / (y2 - y1) + x1:
            c = not c
    return c


def dotmap(topo, allowed, step, lon0, lon1, lat0, lat1, label):
    sx, sy = topo["transform"]["scale"]; tx, ty = topo["transform"]["translate"]
    arcs = []
    for arc in topo["arcs"]:
        x = y = 0; pts = []
        for dx, dy in arc:
            x += dx; y += dy
            pts.append((x * sx + tx, y * sy + ty))
        arcs.append(pts)

    def ring(idx):
        out = []
        for i in idx:
            a = arcs[i] if i >= 0 else arcs[~i][::-1]
            out.extend(a if not out else a[1:])
        return out

    nums = {ISO_NUM[c] for c in allowed if c != "XK"}
    countries = []
    for g in topo["objects"]["countries"]["geometries"]:
        polys = []
        if g["type"] == "Polygon":
            polys = [[ring(r) for r in g["arcs"]]]
        elif g["type"] == "MultiPolygon":
            polys = [[ring(r) for r in p] for p in g["arcs"]]
        ok = g.get("id") in nums or ("XK" in allowed and g.get("properties", {}).get("name") == "Kosovo")
        boxes = [(min(q[0] for q in p[0]), max(q[0] for q in p[0]), min(q[1] for q in p[0]), max(q[1] for q in p[0])) for p in polys]
        countries.append((ok, polys, boxes))

    def hit(x, y):
        for ok, polys, boxes in countries:
            for p, (a, b, c, d) in zip(polys, boxes):
                if a <= x <= b and c <= y <= d and inside(x, y, p[0]) and not any(inside(x, y, h) for h in p[1:]):
                    return ok
        return None

    paths = {False: [], True: []}
    y = lat1; row = 0
    while y > lat0:
        x = lon0 + (step / 2 if row % 2 else 0); runs = []  # [status, first x, extra dots]
        prev = None
        while x < lon1:
            h = hit(x, y)
            if h is not None and h == prev:
                runs[-1][2] += 1
            elif h is not None:
                runs.append([h, round((x - lon0) / step, 1), 0])
            prev = h
            x += step
        # one subpath per run of adjacent dots: stroke-dasharray "0 1" puts a dot on every unit
        for ok, px, n in runs:
            paths[ok].append(f"M{px:g} {round((lat1 - y) / step, 1):g}h{n}.1")
        y -= step; row += 1
    w, h = (lon1 - lon0) / step, (lat1 - lat0) / step
    return (f'<svg class="map" viewBox="-1 -1 {w+2:g} {h+2:g}" role="img" aria-label="{label}: allowed countries highlighted">'
            f'<path class="land" d="{"".join(paths[False])}"/><path class="ok" d="{"".join(paths[True])}"/></svg>')


def render(fence_path, atlas_path):
    fence = json.loads(pathlib.Path(fence_path).read_text())
    hosts = json.loads((ROOT / "_shared/fleet-addressing.json").read_text())["unprotected_hosts"]
    sso = json.loads((ROOT / "infra-sec_caddy/build.json").read_text())
    allowed = fence["allowed_countries"]
    unmapped = [c for c in allowed if c != "XK" and c not in ISO_NUM]
    if unmapped:
        sys.exit("no ISO numeric code in gen.py for: " + " ".join(unmapped))

    excluded = [(codes.split(), why) for codes, why in
                re.findall(r"((?:[A-Z]{2} )*[A-Z]{2}) \(([^)]*)\)", fence["_allowed_doc"].split("Excluded on purpose:")[1])]
    if not excluded or any(c in allowed for codes, _ in excluded for c in codes):
        sys.exit("_allowed_doc exclusions are missing or contradict allowed_countries")

    def english(codes):
        n = [NAMES.get(c, c) for c in codes]
        return n[0] if len(n) == 1 else ", ".join(n[:-1]) + " and " + n[-1]

    prose = f"{english(excluded[0][0])} are excluded on purpose ({excluded[0][1]})" + "".join(
        f", and so are {english(codes)} ({why})" for codes, why in excluded[1:])

    chips = [("ok", "EU-27")] if set(EU27) <= set(allowed) else [("ok", " ".join(c for c in allowed if c in EU27))]
    chips += [("ok", " ".join(c for c in g if c in allowed)) for g in GROUPS]
    named = set(EU27 + sum(GROUPS, []) + ["US"])
    chips += [("ok", " ".join(c for c in allowed if c not in named)), ("ok", "US" if "US" in allowed else "")]
    chips += [("no", " ".join(codes)) for codes, _ in excluded]

    opened = fence["global_hosts"]
    html = [h for h in opened if hosts.get(h, "").startswith("HTML only")]
    html.sort(key=lambda h: (h != "linktree.diegonmarcos.com", h != "diegonmarcos.com"))
    label = lambda h: h if h.count(".") == 1 else h.split(".")[0]
    signin = [h for h, d in hosts.items() if d.startswith("HTML+API") and h not in opened]
    signin += [h for h in sso["caddy_config"]["edge_auth"]["multi_sso"]["hosts"] if h not in signin]
    private = [e["host"] for e in fence["edge_terminated"]]
    private += [h for h, d in hosts.items() if d.startswith("HTML only") and h not in opened]
    protocols = [h for h in opened if hosts.get(h, "").startswith("protocol:")]
    db = re.fullmatch(r"IP Geolocation by (\S+) \((\S+)\), (.+)", fence["db"]["license"])

    topo = atlas(atlas_path)
    subs = {
        "__MAP_WORLD__": dotmap(topo["110m"], allowed, 2.0, -180, 180, -58, 84, "World map"),
        "__MAP_EUROPE__": dotmap(topo["50m"], allowed, 0.85, -25, 45, 34, 72, "Europe"),
        "__EXCLUDED_PROSE__": prose,
        "__CHIPS__": "".join(f'<span class="chip {k}">{t}</span>' for k, t in chips if t),
        "__SIGNIN__": ", ".join(label(h) for h in signin),
        "__PRIVATE__": ", ".join(label(h) for h in private),
        "__OPEN_LINKS__": ", ".join(f'<a href="https://{h}">{label(h)}</a>' for h in html),
        "__PROTOCOLS__": " and ".join("VPN" if label(h) == "vpn" else label(h).capitalize() for h in protocols),
        "__DB_NAME__": db[1], "__DB_URL__": db[2], "__DB_LICENSE__": db[3],
    }
    page = re.sub(r"__[A-Z_]+?__", lambda m: subs[m[0]], (HERE / "layout.html").read_text())
    # the page sits in a backtick-quoted Caddyfile token, and a bare "}" line would end a site block
    if "`" in page or re.search(r"^\}$", page, re.M):
        sys.exit("page would break the Caddyfile (backtick or bare closing brace line)")
    return page


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--fence", default=ROOT / "_shared/geo-fence.json")
    ap.add_argument("--atlas")
    a = ap.parse_args()
    page = render(a.fence, a.atlas)
    if not a.check:
        OUT.write_text(page)
    elif OUT.read_text() != page:
        sys.exit("STALE: geo-restricted.html.tpl differs from a fresh render (run python3 -I infra-sec_caddy-public/src/geo-page/gen.py)")
