# ntfy server configuration (auth enabled)
base-url: https://@DOMAIN@

# Cache and retention
cache-file: /var/cache/ntfy/cache.db
cache-duration: 720h
attachment-cache-dir: /var/cache/ntfy/attachments

# Limits
visitor-request-limit-burst: 60
visitor-request-limit-replenish: 10s
visitor-message-daily-limit: 0
# The WireGuard mesh and loopback are trusted callers (the fleet's own pollers: Cloud C3 reader, c3-infra-api, rss-gateway): they share
# one visitor per source address, and a refresh storm of any of them drained the 60-request bucket and answered 429 to the others.
# Exempt from the request rate limit (the subscription limit still applies: readers batch below 30 topics per request).
# Docker runs here with iptables off and the userland proxy on, so a mesh reader of the published 10.0.0.6:8090 reaches ntfy from the bridge gateway
# (172.18.0.1), never from its own 10.0.0.x address: the mesh ranges alone exempted nothing (a burst of 120 reads from oci-mail got 119 x 429, #2157).
# 172.16.0.0/12 (the docker bridges) is therefore exempt too; requests that come through Caddy carry the real client in X-Forwarded-For and are still limited.
visitor-request-limit-exempt-hosts: "127.0.0.1,10.0.0.0/24,10.1.0.0/24,172.16.0.0/12"

# Auth — admin API access (Caddy injects credentials, anonymous r/w preserved)
auth-file: /var/cache/ntfy/auth.db
auth-default-access: read-write

# Web interface
enable-login: true
enable-signup: false
enable-reservations: false

# Listen on non-default port (host networking — port 80 is Caddy's)
listen-http: :@PORT@

# Behind reverse proxy (Authelia handles auth)
behind-proxy: true
