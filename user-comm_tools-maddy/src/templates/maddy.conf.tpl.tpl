## Maddy Mail Server — declarative config (nix-generated)
## Source: ~/git/cloud-t-infra/a_solutions/aa-sui_tools-maddy/src/
## Secrets substituted at deploy time by init.sh from .secrets

# ── Base variables ────────────────────────────────────────────────
$(hostname) = @MAIL_DOMAIN@
$(primary_domain) = @DOMAIN@
$(local_domains) = $(primary_domain)

# TLS: wildcard cert from Caddy (*.diegonmarcos.com)
tls file /data/tls/fullchain.pem /data/tls/privkey.pem

# ── Local storage & authentication ────────────────────────────────
auth.pass_table local_authdb {
    table sql_table {
        driver sqlite3
        dsn credentials.db
        table_name passwords
    }
}

storage.imapsql local_mailboxes {
    driver sqlite3
    dsn imapsql.db

    # Delivery-time routing. POSIX sh script reads /data/mail-rules.json and
    # returns exactly ONE destination folder per incoming message. Maddy has
    # no Sieve/tag system — this is pure MOVE. (Replaces the former post-hoc
    # IMAP polling sorter that killed the IMAP backend under load, and the
    # earlier Python wrapper that pretended to emit IMAP keyword flags.)
    imap_filter {
        command /usr/local/bin/mail-sieve-subset-delivery-shadow {account_name} {sender} {rcpt_to} {subject}
    }
}

# ── SMTP endpoints + message routing ─────────────────────────────
hostname $(hostname)

table.chain local_rewrites {
    optional_step regexp "(.+)\+(.+)@(.+)" "$1@$3"
    optional_step static {
        # every declared build.json#users.*.aliases: the alias local part delivers to that user's mailbox
@ALIAS_ENTRIES@
    }
}

msgpipeline local_routing {
    destination postmaster $(local_domains) {
        modify {
            replace_rcpt &local_rewrites
        }
        # Dual-write: store in maddy's own imapsql AND mirror to Stalwart
        # (the JMAP/IMAP store on :2443/:2993). The two legs are NOT atomic:
        # local_mailboxes is written synchronously (its failure does defer/
        # reject this delivery), but stalwart_relay is only ever reached via
        # the on-disk stalwart_queue below. That means the inbound SMTP
        # transaction is acknowledged as soon as the message is durably
        # queued on /data — a transient Stalwart failure (e.g. its own rate
        # limiting, "452 4.4.5 Rate limit exceeded") is retried with
        # exponential backoff by maddy's queue and can NEVER propagate back
        # as an RCPT/DATA error to the inbound caller (CF Worker ->
        # c3-public-api -> here). Before this queue existed, deliver_to
        # &stalwart_relay ran synchronously in this same pipeline, so a
        # Stalwart 452 turned into a maddy 5xx/4xx here, which the HTTP
        # bridge surfaced as a 500 with no retry — dropping the message from
        # both local_mailboxes and Stalwart. This completes Phase 3 of the
        # Stalwart migration: inbound external mail (via
        # http-to-smtp-proxy-api / CF Worker -> :25) and mail-puller
        # re-injections (via submission :465) both converge here.
        deliver_to &local_mailboxes
        deliver_to &stalwart_queue
    }
    default_destination {
        reject 550 5.1.1 "User doesn't exist"
    }
}

# Parallel-fan-out pipeline (#1811): maddy's own store ONLY. The CF Worker
# delivers every inbound message to Gmail, maddy and Stalwart in parallel, so
# Stalwart gets its copy straight from the Worker at the same moment; mirroring
# here as well would put every message into Stalwart twice (neither store
# dedups on Message-ID - the 2026-08-18 shadow-leg duplication). Same rcpt
# rewrite and the same local_mailboxes target (sieve included) as local_routing.
# Port 25 keeps local_routing (with the mirror) for every other ingress.
msgpipeline local_routing_direct {
    destination postmaster $(local_domains) {
        modify {
            replace_rcpt &local_rewrites
        }
        deliver_to &local_mailboxes
    }
    default_destination {
        reject 550 5.1.1 "User doesn't exist"
    }
}

# ── Inbound SMTP, direct (port 2526) — CF Worker fan-out leg (#1811) ─────────
# Same limits and Tier-2 checks as :25; the only difference is the pipeline
# (no Stalwart mirror, see local_routing_direct). WG binds only, like :25.
smtp @LISTEN_2526@ {
    limits {
        all rate 20 1s
        all concurrency 10
    }
    check {
        dkim
        spf
    }
    default_source {
        destination postmaster $(local_domains) {
            deliver_to &local_routing_direct
        }
        default_destination {
            reject 550 5.1.1 "User doesn't exist"
        }
    }
}

# ── Inbound SMTP (port 25) — from CF Worker via c3-public-api bridge ──────────
# Phase 4 dual-bind: `@LISTEN_25@` expands to one `tcp://<ip>:25` per bind in
# build.json extra_ports[port=25].bind (wg0 10.0.0.3 + wg-public 10.1.0.3).
smtp @LISTEN_25@ {
    limits {
        all rate 20 1s
        all concurrency 10
    }

    # ── Security: two-tier architecture ────────────────────────────────
    # Tier 1 (IP-based) — handled by Cloudflare Email Routing (the MX): it
    # sees the true sender IP and enforces SPF/DKIM/DMARC before the CF
    # Worker -> c3-public-api bridge delivers here over WG. Maddy never
    # sees the real sender IP (no XCLIENT / Proxy Protocol) — inbound
    # connections arrive from the WG hop (c3-public-api, 10.0.0.4), so
    # IP-tier checks (rDNS, DNSBL, SPF-on-IP) cannot run here.
    #
    # Tier 2 (signature-based) — handled by Maddy on message content:
    check {
        dkim
        spf
    }
    # spf evaluates the WG hop IP, not the real sender — expect fail/softfail.
    # Defaults: softfail ignored; fail deferred to DMARC (enforce_early no),
    # which decides on aligned DKIM.
    # DMARC is enabled by default — aligns DKIM/SPF with From header (p=reject)

    default_source {
        destination postmaster $(local_domains) {
            deliver_to &local_routing
        }
        default_destination {
            reject 550 5.1.1 "User doesn't exist"
        }
    }
}

# ── Submission (port 465) — authenticated outbound ───────────────
# Phase 4 dual-bind via `@LISTEN_465@` — one `tls://<ip>:465` per bind in
# build.json extra_ports[port=465].bind (wg0 10.0.0.3 + wg-public 10.1.0.3).
# Loopback bind retained UNTIL vm-pilot/network/etc-hosts-clean.nix ships to
# oci-mail (HM workflow currently blocked). Once /etc/hosts hijack is gone,
# the loopback duplicates are no longer needed and can be dropped. Tracker:
# pair-removal with etc-hosts-clean activation (see commits 8048d87da/ffce1b537).
# 587 (2026-12-23): STARTTLS submission for clients that cannot use implicit TLS (Dagu's failure mail,
# infra-obs_dagu lib/mail-failure.sh). Bound to the mesh address only (build.json extra_ports[port=587].bind). Both
# endpoints import ONE snippet (submission_pipeline), so auth, limits and routing cannot drift. Maddy offers no AUTH
# before STARTTLS (insecure_auth stays off). Both offer SASL PLAIN only: the LOGIN added on 587 for Dagu's own mailer
# (#2258) went with it (#2269; Dagu 2.31.1 still tries LOGIN first and cannot fall back, so base.yaml has no smtp
# block). Guard: src/test-submission-587.py.
(submission_pipeline) {
    limits {
        all rate 50 1s
    }

    auth &local_authdb

    source $(local_domains) {
        check {
            authorize_sender {
                prepare_email &local_rewrites
                user_to_email identity
            }
            # #2379 our own HTTPS List-Unsubscribe on every local sender's mail, so the OCI relay adds none of its
            # own. The one place it is added; the relay's signature is computed after it.
            command /bin/sh /etc/maddy/mail-list-unsubscribe.sh @LIST_UNSUBSCRIBE_URL@
        }

        # #2379 maddy does not sign: the OCI relay signs every message with d=$(primary_domain)
        # s=oci-mrs-202604, which carries DMARC alignment. Maddy's own s=default signature never verified (it used a
        # key it had generated, not the published one, and the private key in the secret is invalid: p*q != n, maddy
        # refuses to load it). Signing here again needs a new key pair and its DNS record first.
        default_destination {
            deliver_to &remote_queue
        }
    }
    default_source {
        # Authenticated relay from external accounts (mail-puller fetching
        # Gmail / Outlook IMAP and re-injecting). Non-local envelope-FROM
        # allowed — the auth gate (&local_authdb above) is what vouches.
        # We accept only LOCAL recipients here (no DKIM, no outbound queue):
        # external→local relay, never external→external open relay.
        destination postmaster $(local_domains) {
            deliver_to &local_routing
        }
        default_destination {
            reject 550 5.7.1 "Relay denied: external sender + external recipient (open-relay guard)"
        }
    }
}

submission @LISTEN_465@ tls://127.0.0.1:465 {
    import submission_pipeline
}

submission @LISTEN_587@ {
    import submission_pipeline
}

# ── Stalwart relay (local JMAP/IMAP store ingest) ─────────────────
# Stalwart SMTP ingest port (since #1821 on oci-apps, build.json stalwart_relay).
# Plain SMTP over the WG mesh; unauthenticated local delivery to local recipients,
# mirroring how http-to-smtp-proxy-api uses this same shadow port. STARTTLS
# is opportunistic (Stalwart advertises it) but not required on-host.
target.smtp stalwart_relay {
    targets tcp://@STALWART_RELAY_HOST@:@STALWART_RELAY_PORT@
    # Plain SMTP: WG already encrypts the mesh transport, and
    # Stalwart's STARTTLS cert won't validate against the mesh IP.
    # Matches http-to-smtp-proxy-api's shadow delivery to this same port.
    starttls no
}

# Durable on-disk queue in front of stalwart_relay. Decouples the Stalwart
# mirror from the inbound SMTP transaction: local_routing hands off here and
# is done (message already persisted under /data/queue-stalwart, surviving
# container restarts), while this queue retries stalwart_relay independently
# with exponential backoff. This is what stops a transient Stalwart failure
# (e.g. its own rate limiter) from ever rejecting the inbound delivery.
target.queue stalwart_queue {
    target &stalwart_relay
    location /data/queue-stalwart
    max_tries 20
}

# ── Outbound relay (OCI SMTP) ─────────────────────────────────────
target.smtp outbound_delivery {
    targets tcp://@OCI_RELAY_HOST@:@OCI_RELAY_PORT@
    auth plain {env:OCI_RELAYUSER} {env:OCI_RELAYPASSWORD}
    starttls yes
}

target.queue remote_queue {
    target &outbound_delivery

    autogenerated_msg_domain $(primary_domain)
    bounce {
        destination postmaster $(local_domains) {
            deliver_to &local_routing
        }
        default_destination {
            reject 550 5.0.0 "Refusing to send DSNs to non-local addresses"
        }
    }
}

# ── IMAP access ───────────────────────────────────────────────────
# Phase 4 dual-bind via `@LISTEN_993@` and `@LISTEN_143@` (wg0 + wg-public).
# Loopback bind temporarily retained pending etc-hosts-clean.nix activation.
imap @LISTEN_993@ tls://127.0.0.1:993 @LISTEN_143@ tcp://127.0.0.1:143 {
    auth &local_authdb
    storage &local_mailboxes
}
