  handle_errors {
      # An `error` answer (geo fence, refused credential) drops the site's deferred header block, so
      # HSTS is set again here (#1215).
      header Strict-Transport-Security "max-age=@HSTS_MAX_AGE@; includeSubDomains; preload"
      # Geo-fence refusal (#1102): HTML clients get the explanation page, everyone else plain 403.
      @geo_html {
        expression `{err.message} == "geo-restricted"`
        header Accept *text/html*
      }
      handle @geo_html {
        # #2401: the page echoes the requested URI, so only its safe leading characters are reflected
        # (no markup, no braces).
        map {http.request.uri} {geo_uri} {
          ~^([A-Za-z0-9/._%~?&=+,;:@!*()-]*) $1
          default /
        }
        header Content-Type "text/html; charset=utf-8"
        header Cache-Control "no-store"
        header X-Edge-Geo-Block "1"
        respond `@GEO_PAGE@` 403
      }
      @geo_any expression `{err.message} == "geo-restricted"`
      handle @geo_any {
        header X-Edge-Geo-Block "1"
        respond "Forbidden" 403
      }
      @backend_error expression `@CODES_EXPR@`
      handle @backend_error {
        # Truthful fallback. A backend error (upstream down/unreachable) must NOT
        # masquerade as 200 — a plain `file_server` serves the error page with 200,
        # a FALSE GREEN that hid genuinely-down services behind the edge
        # (openobserve/news-gdelt/c3-infra-api, 2026-06-23: public probe saw 200
        # wormhole while the service was absent). Serve the page but PRESERVE the
        # real upstream status, and tag the response so probes detect the fallback
        # deterministically instead of guessing from the body.
        header X-Edge-Fallback "1"
        header X-Edge-Upstream-Status "{err.status_code}"
        root * @ERR_ROOT@
        rewrite * /@ERR_FILE@
        file_server {
          status {err.status_code}
        }
      }
    }