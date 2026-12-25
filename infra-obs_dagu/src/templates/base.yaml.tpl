shell: /bin/bash

# #2259 steps run one after the other unless a DAG says `type: graph`. Dagu 2.5.0 defaulted to this; 2.31.1 defaults to
# graph, which ran every multi-step DAG without `depends` in parallel. Guard: src/dags/test_dagu-engine.py.
type: chain

# #2269 no smtp block on purpose: Dagu sends no mail itself. Its mailer (still so in 2.31.1) tries SASL LOGIN first and
# retries PLAIN on the connection it already closed, and maddy offers PLAIN only. The failure mail is sent by
# lib/mail-failure.sh (curl, AUTH PLAIN) from the handler below. Guard: src/dags/test_smtp-submission.py.

# #2258 maddy's no-reply password (lib/mail-failure.sh logs in with it), read from the container env (compose env_file, passed through by DAGU_ENV_PASSTHROUGH).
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
