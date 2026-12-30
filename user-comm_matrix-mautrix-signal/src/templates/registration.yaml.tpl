# Appservice registration for the Continuwuity homeserver. as_token / hs_token
# are ${PLACEHOLDERS} injected from .secrets by the deploy pre_hook. The
# homeserver installs the rendered file itself on every start
# (matrix-continuwuity build.json `appservices` -> admin_execute), so this
# sops pair is the only place the tokens are declared. Deploy this bridge
# before the homeserver when rotating them.
id: signal
url: @APPSERVICE_ADDRESS@
as_token: "${AS_TOKEN}"
hs_token: "${HS_TOKEN}"
sender_localpart: _bot_signalbot
rate_limited: false
namespaces:
    users:
        - regex: '^@signalbot:@DOMAIN@$'
          exclusive: true
        - regex: '^@signal_.*:@DOMAIN@$'
          exclusive: true
    aliases:
        - regex: '^#signal_.*:@DOMAIN@$'
          exclusive: true
