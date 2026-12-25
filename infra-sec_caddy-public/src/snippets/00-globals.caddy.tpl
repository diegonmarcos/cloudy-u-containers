{
  # Upstreams use raw WG IPs (not DNS) — Caddy is the *.mesh.diegonmarcos.com target
  @DEBUG_LINE@
  admin @ADMIN_BIND@
  # #2420 a reload or drain closes long requests after this, like stop_grace_period did on a recreate
  grace_period @GRACE_PERIOD@
  order @ORDER@
  # geo-fence (#1102): `error` must run before forward_auth so a denied country never reaches auth.
  order error first
  auto_https @AUTO_HTTPS@
  # ACME via DNS-01 (Cloudflare) — eliminates port-80 HTTP-01 dependency
  # and supports wildcard certs for *.diegonmarcos.com. Token sourced
  # from .secrets (env_file in compose.nix). Phase 2a of public-surface
  # collapse plan (a0_tasks/TASK-net-20260508-01_collapse-public-to-443.md).
  # resolvers 1.1.1.1: caddy-public's HOST resolver is Hickory (10.0.0.1),
  # which answers *.diegonmarcos.com → 10.0.0.1 and has NO view of the
  # Cloudflare _acme-challenge TXT. Without this, certmagic creates the TXT
  # fine but its propagation poll asks Hickory, never sees it, and EVERY edge
  # cert times out ("waiting for record to fully propagate" — apex / vpn /
  # suite / nexus stuck at attempt 21, 2026-06-23). 1.1.1.1 polls Cloudflare's
  # public authoritative view directly.
  # Same default as gcp-proxy's caddy, so the two instances cannot drift on
  # TLS again: the 2026-06-23 fix landed here and not there, and the result
  # was 29 uncertificated vhosts on the other host. 8.8.8.8 is a fallback if
  # 1.1.1.1 is unreachable; the explicit propagation delay/timeout keep the
  # first poll from racing the TXT write. Values taken from the per-site
  # blocks that survived that incident.
  acme_dns cloudflare {env.CF_API_TOKEN} {
    resolvers 1.1.1.1 8.8.8.8
    propagation_delay 30s
    propagation_timeout 5m
  }
  # caddy-l4 owns :443 (Phase 3): https_port 8443 keeps Caddy HTTPS off
  # the public socket so caddy-l4 SNI mux + fall-through can run.
  https_port 8443
  # Disable HTTP/3 / QUIC — UDP/443 is reserved for WireGuard fallback
  # (firewall.nix on hub redirects udp/443 → udp/51820 for peers behind
  # networks that block 51820/udp). Phase 4 of collapse plan.
  servers {
    protocols h1 h2
    # PROXY protocol unwrap for the local caddy-l4 → :8443 hop. caddy-l4
    # owns :443 and pipes TLS to 127.0.0.1:8443 with `proxy_protocol v2`
    # prepended (caddyfile.nix @notmail fall-through). Without this wrapper
    # the HTTP layer saw remote_ip=127.0.0.1 for EVERY request, so the
    # wg-only tier gate (`@not_wg not remote_ip 10.0.0.0/24`) returned
    # Forbidden to legitimate WG clients (vault.diegonmarcos.com regression,
    # 2026-06-12). Order matters: proxy_protocol BEFORE tls — the PP header
    # arrives ahead of the TLS ClientHello. `allow 127.0.0.1/32` restricts
    # PP trust to the local hop; anything else cannot spoof a client IP.
    listener_wrappers {
      proxy_protocol {
        allow 127.0.0.1/32
      }
      tls
    }
  }
  on_demand_tls {
    ask @ODT_ASK_URL@
  }
@L4_SECTION@
}
