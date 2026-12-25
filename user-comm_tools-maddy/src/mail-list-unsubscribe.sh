#!/bin/sh
# #2379 maddy check.command on the submission pipeline (mail that leaves through the OCI relay): stdin is the message,
# stdout the header fields maddy adds before it signs. OCI Email Delivery puts its own one-click unsubscribe on a mail
# that carries no HTTPS List-Unsubscribe of the sender's, and one tap on it suppresses the address for every fleet mail.
# A sender's own List-Unsubscribe is left alone. $1 = our URL (build.json oci_relay.list_unsubscribe_url).
# Guard: src/test-relay-headers.py.
awk '{ sub(/\r$/, "") }
     !body && $0 == "" { body = 1 }
     !body && tolower($0) ~ /^list-unsubscribe:/ { found = 1 }
     END { exit found ? 0 : 1 }' && exit 0
printf 'List-Unsubscribe: <%s>\r\nList-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n\r\n' "${1:?}"
