shell: /bin/bash

# #2259 steps run one after the other unless a DAG says `type: graph`. Dagu 2.5.0 defaulted to this; 2.31.1 defaults to
# graph, which ran every multi-step DAG without `depends` in parallel. Guard: src/dags/test_dagu-engine.py.
type: chain

smtp:
  # #2258: maddy's mesh-only STARTTLS submission listener. Dagu's notification mailer has no implicit-TLS mode (still so in 2.31.1:
  # STARTTLS only; :465 ended every mail with "mail sending timeout after 30s"). The host is maddy's mesh name, never its IP or mail.diegonmarcos.com (which
  # is the webmail here): the name must resolve to maddy and be a SAN on its cert. No skip-verify, no plaintext.
  # The password is maddy's own no-reply secret, imported by build.json secrets_from (one source, no second copy).
  # Dagu expands smtp fields from DAG env and `secrets:` only, never from the container environment: a bare
  # $VAR here was sent literally (maddy: 535 Invalid credentials). The `secrets:` entry below is what defines it.
  # Guard: src/dags/test_smtp-submission.py.
  host: maddy.mesh.diegonmarcos.com
  port: "587"
  username: "no-reply@diegonmarcos.com"
  password: "$MADDY_NOREPLY_PASSWORD"

# #2258 the smtp password above, read from the container env (compose env_file, passed through by DAGU_ENV_PASSTHROUGH).
secrets:
  - name: MADDY_NOREPLY_PASSWORD
    provider: env
    key: MADDY_NOREPLY_PASSWORD

mail_on:
  failure: false
  success: false

# #2259 no error_mail / info_mail on purpose: Dagu sends a status mail only when its mail block exists, and the failure
# mail is sent by lib/mail-failure.sh (failure handler below). Dagu 2.31.1's own mailer wraps base64, so with an
# error_mail block here every opted-in failure would be mailed twice. `mail_on` above stays the opt-in the script reads.
# Guard: src/dags/test_dagu-engine.py.

# #2119 Alerts > Dagu: every DAG run that fails posts one message to the ci_dagu channel (WG mesh address of ntfy on oci-apps,
# never a public route). The handler never fails the run: a missing ntfy is not a second incident.
# #2258 then the failure mail of a DAG that opts in (mail_on.failure), sent by lib/mail-failure.sh (written when Dagu 2.5.0's
# own mailer wrote unwrapped base64 that maddy refuses). Its exit status is the handler's: a lost mail shows as a failed
# handler in Dagu, after ntfy has already posted.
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
      /bin/sh /var/lib/dagu/dags/lib/mail-failure.sh
