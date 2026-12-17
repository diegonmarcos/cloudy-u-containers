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
visitor-request-limit-exempt-hosts: "127.0.0.1,10.0.0.0/24,10.1.0.0/24"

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
