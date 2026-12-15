shell: /bin/bash

smtp:
  host: 10.0.0.3
  # Maddy on oci-mail disables port 587 (Mailu→Maddy migration left
  # only :465 implicit-TLS active per the dovecot proxy.conf). Dagu's
  # mail_on.failure / .success notifications were dialing :587 and
  # getting ECONNREFUSED, so failure emails never reached me@. Use 465
  # (Dagu honours implicit TLS when the port is 465 — no `tls: true`
  # needed).
  port: "465"
  username: "no-reply@diegonmarcos.com"
  password: "$NOREPLY_PASSWORD"

mail_on:
  failure: false
  success: false

error_mail:
  from: no-reply@diegonmarcos.com
  to:
    - me@diegonmarcos.com
  prefix: "[Dagu FAIL]"
  attach_logs: true

info_mail:
  from: no-reply@diegonmarcos.com
  to:
    - me@diegonmarcos.com
  prefix: "[Dagu OK]"

# #2119 Alerts > Dagu: every DAG run that fails posts one message to the ci_dagu channel (WG mesh address of ntfy on oci-apps,
# never a public route). The handler never fails the run: a missing ntfy is not a second incident.
handler_on:
  failure:
    command: |
      curl -s -m 10 -X POST "http://10.0.0.6:8090/ci_dagu" \
        -H "Title: [Dagu FAIL] ${DAG_NAME:-unknown}" \
        -H "Priority: 4" \
        -H "Tags: x,dagu" \
        -d "DAG: ${DAG_NAME:-unknown}
      Run: ${DAG_RUN_ID:-unknown}
      Status: failed" || true
