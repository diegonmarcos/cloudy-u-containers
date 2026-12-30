#!/usr/bin/env python3
"""#2498 the homeserver may push to the fleet ntfy gateway and to no other private address."""
import ipaddress, json, pathlib, sys

HERE = pathlib.Path(__file__).resolve().parent
push = json.loads((HERE.parent / "build.json").read_text())["push"]
nets = [ipaddress.ip_network(c) for c in push["ip_range_denylist"]]
gateway = ipaddress.ip_address(push["gateway_ip"])


def denied(a):
    a = ipaddress.ip_address(a)
    return any(a.version == n.version and a in n for n in nets)


assert not denied(gateway), "the push gateway is still denied"
# the neighbours of the hole, and one address of every default range, stay denied
for a in [str(gateway - 1), str(gateway + 1), "10.0.0.1", "10.255.255.255", "127.0.0.1", "172.16.0.1", "192.168.1.1", "100.64.0.1",
          "169.254.169.254", "198.18.0.1", "224.0.0.1", "::1", "fe80::1", "fd0c:1d00::6"]:
    assert denied(a), f"{a} is no longer denied"
ten = ipaddress.ip_network("10.0.0.0/8")
covered = sum(n.num_addresses for n in nets if n.version == 4 and n.subnet_of(ten))
assert covered == ten.num_addresses - 1, f"10/8 covers {covered}, want all but one"
print("PASS: push reaches the gateway only")
