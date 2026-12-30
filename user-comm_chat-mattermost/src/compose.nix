# compose.nix — docker-compose spec for chat-mattermost.
# engine.nix serialises this attrset via lib.generators.toYAML and deep-merges
# _shared/compose-defaults.json into every service.
#
# Three services share the VM network (network_mode: host):
#   mattermost         — team-chat UI/API (wraps upstream via binariesImage)
#   postgres           — database (upstream image directly)
#   mattermost-bots    — ntfy bridge + C3 slash-command bot (python upstream
#                        + assets/ntfy-bridge.py mounted from dist/assets/)
#
# ntfy_topics flow into the bots service from container.ntfy_topics, which is
# emitted into 1_cloud-configs/dist/build-mattermost.json by cloud-data-config-
# derive.ts (FIRE RULE 4 — data-driven, single source of truth). The list is
# declared in bc-obs_ntfy/build.json#.topics; parseNtfy lifts it into
# _cloud-data-consolidated.json#.configs.ntfy.topics; derive forwards it as
# the ntfy_topics field on every container of the chat-mattermost service
# (build-mattermost.json + build-mattermost-bots.json + build-mattermost-
# postgres.json all carry it for consistency). Adding a topic = edit
# bc-obs_ntfy/build.json + rebuild; no sync-topics.sh, no ntfy-topics.nix.
{ buildJson, container, base_domain }:

let
  app   = buildJson.containers.app;    # mattermost
  db    = buildJson.containers.db;     # postgres
  bots  = buildJson.containers.bots;   # python bridge

  svc = container.services;

  # Engine emits dist/code/<arch>/Dockerfile (wraps buildJson.containers.app.image
  # by default) and ships it to GHCR as <name>-binaries:latest. The mattermost
  # container pulls this image.
  binariesImage = "ghcr.io/diegonmarcos/${buildJson.name}-binaries:latest";

  # db_name/db_user come from build.json
  dbName = db.db_name;
  dbUser = db.db_user;

  # Runtime WG addressing (from cloud-data via container.services) and ports
  selfWgIp   = svc."chat-mattermost".ip;          # VM WG IP for this service
  appPort    = buildJson.ports.app;
  dbPort     = buildJson.ports.db;
  c3Port     = buildJson.c3.port;
  pushPort   = buildJson.push.port;                              # #2498 push-relay.py
  c3ApiUrl   = buildJson.c3.api_url;
  # Ollama is fully decommissioned (2026-08-02): "ollama", "ollama-arm" and
  # "ollama-hai" are all gone from cloud-data's services map, so the lookup
  # here failed the whole nix build with `attribute 'ollama-arm' missing`.
  # Agents run on claude-superset-api (below) — that is the only LLM backend.
  ntfyUrl    = "http://${svc.ntfy.ip}:${toString svc.ntfy.ports.app}";
  # #2163 ONE channel list: the infra topics ntfy-bridge.py mirrors come from the generated alert catalogue of cloudy-c3-api (the
  # same file Cloud C3 > Obsv > Alerts reads through GET /alerts/channels), not from a second copy of the ntfy topic list. The
  # catalogue also carries the per-app / per-website channels, which mm-provision.py reads from alert_channels_url at run time.
  alertCatalogue = builtins.fromJSON (builtins.readFile ../../infra-api_cloudy-c3-api/src/code/api/alert-channels.json);
  # #2398 plus the control topic (a recovery closes the open error there); it is in no channel list
  topicsCsv  = builtins.concatStringsSep "," (map (c: c.topic) (builtins.filter (c: c.section == "infra" && (c ? topic)) alertCatalogue.channels)) + "," + buildJson.alert_routing.errors_only.info_topic;
  # claude-superset-api: OpenAI-compat sidecar on the same host (localhost:3117).
  # Declared in build.json#agents so the URL/model are data-driven.
  # agentsLlmBackends is used both as an env-var override attempt on the mattermost
  # container AND as the source JSON for ntfy-bridge.py's config-API bootstrap.
  agentsLlmBackends = builtins.toJSON [{
    id           = "claude-superset";
    name         = "claude-superset";
    displayName  = "Claude (superset-api)";
    type         = "openai";
    apiURL       = buildJson.agents.llm_url;
    apiKey       = "superset";
    defaultModel = buildJson.agents.llm_model;
    tokenLimit   = 131072;
    isDefaultLLM = true;
  }];
in
{
  services = {
    mattermost = {
      image = binariesImage;
      container_name = app.container_name;
      network_mode = "host";
      command = "mattermost server";
      env_file = [ ".secrets" ];
      environment = {
        TZ = buildJson.timezone;
        MM_SQLSETTINGS_DRIVERNAME                            = "postgres";
        MM_SERVICESETTINGS_SITEURL                           = "https://${buildJson.domain}";
        MM_PLUGINSETTINGS_ENABLEUPLOADS                      = "true";
        MM_SERVICESETTINGS_ENABLEINCOMINGWEBHOOKS            = "true";
        MM_SERVICESETTINGS_ENABLECOMMANDS                    = "true";
        MM_SERVICESETTINGS_ENABLEBOTACCOUNTCREATION          = "true";
        MM_SERVICESETTINGS_ENABLEUSERACCESSTOKENS            = "true";
        MM_DISPLAYSETTINGS_EXPERIMENTALTIMEZONE              = "true";
        # #2457 dark is the default theme. The client gets this from a licensed server only, so the cloud-chat-ui plugin saves the
        # same theme for a user who has none, and login-dark.sh (image build) styles the login and signup pages.
        MM_THEMESETTINGS_DEFAULTTHEME                        = "onyx";
        MM_LOCALIZATIONSETTINGS_DEFAULTCLIENTLOCALE          = "en";
        MM_DISPLAYSETTINGS_CLOCKFORMAT                       = "24h";
        MM_SERVICESETTINGS_ALLOWEDUNTRUSTEDINTERNALCONNECTIONS = "localhost,${selfWgIp}";
        # WG-bind ONLY: explicit interface binding to the wg0 mesh IP for this
        # service. Was `:${appPort}` (all interfaces — including the oci-apps
        # public IP). Now only the WG mesh can reach the chat container; public
        # traffic must come through Caddy on gcp-proxy → WG tunnel → here.
        # Per feedback `feedback_ssh_wg_only.md` extended to app-port binds.
        MM_SERVICESETTINGS_LISTENADDRESS                     = "${selfWgIp}:${toString appPort}";

        # ── Stage 3: SMTP / email notifications via Stalwart ────────────────
        # FROM address is me@diegonmarcos.com (Stalwart-hosted mailbox).
        # Server is the Stalwart SMTPS endpoint on oci-mail (port 2465 is
        # the host-mapped form of container port 465 — implicit TLS).
        # MM_EMAILSETTINGS_SMTPPASSWORD lives in src/secrets.yaml (sops);
        # provision the me@ account password in Stalwart admin first, then
        # `sops src/secrets.yaml` and add the encrypted value.
        MM_EMAILSETTINGS_SENDEMAILNOTIFICATIONS              = "true";
        MM_EMAILSETTINGS_FEEDBACKEMAIL                       = "me@diegonmarcos.com";
        MM_EMAILSETTINGS_FEEDBACKNAME                        = "Mattermost";
        MM_EMAILSETTINGS_REPLYTOADDRESS                      = "me@diegonmarcos.com";
        MM_EMAILSETTINGS_SMTPSERVER                          = "smtps.diegonmarcos.com";
        MM_EMAILSETTINGS_SMTPPORT                            = "2465";
        MM_EMAILSETTINGS_CONNECTIONSECURITY                  = "TLS";
        MM_EMAILSETTINGS_SMTPUSERNAME                        = "me@diegonmarcos.com";
        MM_EMAILSETTINGS_SKIPSERVERCERTIFICATEVERIFICATION   = "false";
        MM_EMAILSETTINGS_ENABLESMTPAUTH                      = "true";

        # #2498 Calls media: a free port on the mesh address (plugin env overrides, MM_CALLS_*); clients are on the mesh.
        MM_CALLS_UDP_SERVER_PORT                             = toString buildJson.calls.rtc_port;
        MM_CALLS_TCP_SERVER_PORT                             = toString buildJson.calls.rtc_port;
        MM_CALLS_UDP_SERVER_ADDRESS                          = selfWgIp;
        MM_CALLS_TCP_SERVER_ADDRESS                          = selfWgIp;
        MM_CALLS_ICE_HOST_OVERRIDE                           = selfWgIp;

        # #2498 push goes to the fleet relay (assets/push-relay.py in the bots container): a fleet ntfy device is published to
        # ntfy, every other device (the fork's FCM token) is forwarded to build.json#push.upstream_url as before.
        MM_EMAILSETTINGS_SENDPUSHNOTIFICATIONS               = "true";
        MM_EMAILSETTINGS_PUSHNOTIFICATIONSERVER              = "http://${selfWgIp}:${toString pushPort}";

        # ── Stage 4: Agents plugin (from mattermost/mattermost-plugin-agents) ─
        # Plugin ID is `mattermost-ai` (verified from v2.3.0 plugin.json).
        # Mattermost converts dots/hyphens in plugin IDs to underscores and
        # uppercases for env-var lookup. The env-var keys below are the
        # cleaned-up versions of the original com.mattermost.agents naming
        # I used by mistake in earlier commits (those env vars were silent
        # no-ops because the plugin ID didn't match).
        #
        # Plugin auto-enable via env-var overrides of config.json:
        #   PluginSettings.PluginStates["<plugin-id>"].Enable
        # Each plugin's id comes from its plugin.json. Underscores in env-var
        # path map to nested keys; hyphens/dots in plugin IDs map to
        # underscores in the env-var path. Source-of-truth for available
        # plugins: src/code/arm64/plugins.json. Plugins that REQUIRE OAuth
        # or a server URL to function (github, gitlab, jira, zoom, msteams,
        # matrix-bridge) are intentionally NOT auto-enabled — they appear as
        # inactive in the System Console and the operator enables them once
        # the per-plugin credentials are configured (avoids noisy startup
        # errors / unauthenticated webhook spam in the meantime).
        # First-boot auto-install + auto-enable of all 20 baked plugins.
        # Two gates in Mattermost's prepackaged loader (server/channels/app/
        # plugin.go: processPrepackagedPlugin):
        #
        #   1. PluginSettings.AutomaticPrepackagedPlugins MUST be true,
        #      otherwise: "Not installing prepackaged plugin: automatic
        #      prepackaged plugins disabled".
        #
        #   2. PluginSettings.PluginStates[plugin.Manifest.Id].Enable MUST
        #      be true, otherwise: "Not installing prepackaged plugin: not
        #      previously enabled".
        #
        # The flat env-var path approach
        # (MM_PLUGINSETTINGS_PLUGINSTATES_<UPPERCASE_ID>_ENABLE=true)
        # CANNOT reach plugin IDs containing dots or hyphens because
        # Mattermost's parser collapses both to underscores in the resulting
        # map key — so `MM_..._COM_MATTERMOST_CALLS_ENABLE` builds key
        # `com_mattermost_calls`, which fails the lookup against the
        # plugin's actual manifest ID `com.mattermost.calls`. Verified empi-
        # rically 2026-06-06 — startup log shows the "not previously
        # enabled" branch for all 19 dot/hyphen-bearing IDs.
        #
        # Fix: pass PluginStates as a single JSON-valued env var. Mattermost
        # accepts JSON for complex/map config keys and the JSON string keys
        # preserve dots/hyphens exactly (no parser normalization).
        MM_PLUGINSETTINGS_AUTOMATICPREPACKAGEDPLUGINS = "true";
        MM_PLUGINSETTINGS_PLUGINSTATES = builtins.toJSON {
          "mattermost-ai"                                    = { Enable = true; };
          "com.mattermost.calls"                             = { Enable = true; };
          "github"                                           = { Enable = true; };
          "com.mattermost.plugin-channel-export"             = { Enable = true; };
          "focalboard"                                       = { Enable = true; };
          "jira"                                             = { Enable = true; };
          "zoom"                                             = { Enable = true; };
          "com.mattermost.msteams-sync"                      = { Enable = true; };
          "com.mattermost.msteamsmeetings"                   = { Enable = true; };
          "com.github.manland.mattermost-plugin-gitlab"      = { Enable = true; };
          "com.mattermost.plugin-todo"                       = { Enable = true; };
          "com.mattermost.plugin-matrix-bridge"              = { Enable = true; };
          "com.mattermost.confluence"                        = { Enable = true; };
          "com.mattermost.gcal"                              = { Enable = true; };
          "com.mattermost.google-meet"                       = { Enable = true; };
          "com.mattermost.plugin-dataminr"                   = { Enable = true; };
          "com.mattermost.mattermost-plugin-metrics"         = { Enable = true; };
          "com.mattermost.mscalendar"                        = { Enable = true; };
          "mattermost-plugin-servicenow"                     = { Enable = true; };
          "com.mattermost.wrangler"                          = { Enable = true; };
          "cloud-chat-ui"                                    = { Enable = true; };   # #2339, placed in the file store by the image entrypoint
        };

        # Disable plugin signature verification. We ship upstream plugin
        # tarballs verbatim at /mattermost/prepackaged_plugins/ (baked into
        # the image — see code/arm64/Dockerfile + plugins.json). Mattermost
        # auto-installs prepackaged plugins on startup but normally requires
        # a Mattermost-signed signature file (.sig). We don't have access to
        # Mattermost's signing key, so signature verification has to be off
        # for the auto-install to succeed. Without this, startup logs:
        #   "plugin signature verification failed" → plugin not installed.
        # Trade-off is real: any future locally-uploaded plugin also runs
        # without signature check. Acceptable here because plugin uploads are
        # gated by Authelia 2FA at the proxy and the System Console is admin-
        # only behind that.
        MM_PLUGINSETTINGS_REQUIREPLUGINSIGNATURE = "false";

        # MCP server registration via env-var override of:
        #   PluginSettings.Plugins["mattermost-ai"].mcpservers
        # The plugin's settings_schema declares a `Config` field of type
        # "custom" — meaning the System Console UI is a React panel rather
        # than standard form fields. Whether Mattermost's env-var → nested
        # plugin-config mapping accepts a JSON-encoded array here is
        # unverified on v2.3.0 + TE 11.8-rc5. If it doesn't bind, the same
        # six entries can be added in System Console → Plugins → Agents.
        # Either way the data is declared in source.
        #
        # Bearer token interpolation: docker compose substitutes ${VAR}
        # from the project shell env / a .env file in the project dir at
        # compose-up time. .secrets (env_file) is NOT visible to this
        # substitution — it's runtime-only inside the container. The
        # current shape will resolve to literal "Bearer " (empty) until
        # BEARER_TOKEN is exposed at compose-parse time. Tracked as a
        # follow-up; the env-var path may not even take effect first.
        # Remote/HTTP MCP servers the Agents plugin can call. Mirrors the
        # remote-callable subset of ~/.mcp.json (the local stdio servers —
        # cloud-infra-local, cloud-vault-mcp, dtk, plus cloud-cgc-mcp's stdio
        # mode — only work from a local terminal, not Mattermost).
        #
        # ${BEARER_TOKEN} is substituted at compose-up time by docker compose
        # from --env-file .secrets (engine's ENV_FILE_FLAG default). NB the
        # current src/secrets.yaml#BEARER_TOKEN value is the placeholder
        # "CHANGE_ME_*" string — until that's replaced with a real auth token
        # (Authelia OIDC client-credentials grant token / introspect-proxy
        # shared secret / long-lived JWT), every MCP call from Mattermost
        # will 401 at the proxy. Edit via: sops edit src/secrets.yaml
        MM_PLUGINSETTINGS_PLUGINS_MATTERMOST_AI_MCPSERVERS = builtins.toJSON [
          { name = "cloud-infra-mcp";  url = "https://mcp.${base_domain}/c3-infra-mcp/mcp";    headers = { Authorization = "Bearer \${BEARER_TOKEN}"; }; }
          { name = "cloud-services-mcp";url = "https://mcp.${base_domain}/c3-services-mcp/mcp"; headers = { Authorization = "Bearer \${BEARER_TOKEN}"; }; }
          { name = "cloud-cgc-pub-mcp"; url = "https://mcp.${base_domain}/cloud-cgc-pub-mcp/mcp"; headers = { Authorization = "Bearer \${BEARER_TOKEN}"; }; }
          { name = "cloud-mattermost-mcp";url = "https://mcp.${base_domain}/mattermost-mcp/mcp";  headers = { Authorization = "Bearer \${BEARER_TOKEN}"; }; }
          { name = "cloud-mail-mcp";         url = "https://mcp.${base_domain}/mail-mcp/mcp";        headers = { Authorization = "Bearer \${BEARER_TOKEN}"; }; }
          { name = "google-workspace-mcp";url = "https://mcp.${base_domain}/g-workspace/mcp";     headers = { Authorization = "Bearer \${BEARER_TOKEN}"; }; }
          { name = "google-personal-mcp";url = "https://mcp.${base_domain}/g-personal/mcp";      headers = { Authorization = "Bearer \${BEARER_TOKEN}"; }; }
        ];
        MM_PLUGINSETTINGS_PLUGINS_MATTERMOST_AI_MCPENABLED = "true";
        # LLM backends for the Agents plugin: claude-superset-api (OpenAI-compat).
        # The env-var override path may be a silent no-op for complex JSON keys
        # (same caveat as MCPSERVERS above). ntfy-bridge.py's ensure_agents_llm_config()
        # applies the same JSON via GET→PUT /api/v4/config as a reliable fallback.
        MM_PLUGINSETTINGS_PLUGINS_MATTERMOST_AI_LLMBACKENDS = agentsLlmBackends;
      };
      volumes = [
        "mattermost_config:/mattermost/config"
        "mattermost_data:/mattermost/data"
        "mattermost_logs:/mattermost/logs"
        # Plugin dirs are intentionally NOT volume-mounted. The image is
        # the source of truth for installed plugins (see code/arm64/
        # UPSTREAM.txt — "Why baked into image"). Mounting a named volume
        # over /mattermost/plugins shadows the baked plugin: docker only
        # auto-populates a named volume from the image when the volume is
        # created IMPLICITLY by the container start; compose creates
        # named volumes EXPLICITLY ahead of time, so the auto-populate
        # never fires and the empty volume shadows the image content.
        # Trade-off: plugin uploads via Mattermost System Console don't
        # survive a container restart; install plugins by rebuilding the
        # image instead (build_args.MM_PLUGIN_*_URL in build.json).
      ];
      depends_on.postgres = { condition = "service_healthy"; };
      deploy.resources = {
        limits       = { memory = "512M"; cpus = "1.0"; };
        reservations = { memory = "64M"; };
      };
    };

    postgres = {
      image = db.image;
      container_name = db.container_name;
      network_mode = "host";
      env_file = [ ".secrets" ];
      environment = {
        POSTGRES_DB   = dbName;
        POSTGRES_USER = dbUser;
        PGPORT        = toString dbPort;
      };
      volumes = [ "mattermost_postgres:/var/lib/postgresql/data" ];
      healthcheck = {
        test     = [ "CMD-SHELL" "pg_isready -U ${dbUser} -d ${dbName}" ];
        interval = "10s";
        timeout  = "5s";
        retries  = 5;
      };
      deploy.resources = {
        limits       = { memory = "512M"; cpus = "1.0"; };
        reservations = { memory = "64M"; };
      };
    };

    mattermost-bots = {
      image = bots.image;                     # python:3.12-slim (upstream)
      container_name = bots.container_name;
      network_mode = "host";
      env_file = [ ".secrets" ];
      # Mount the bridge script + requirements from dist/assets/ (engine copies
      # them there via extraAssets in flake.nix).
      volumes = [
        "./assets/ntfy-bridge.py:/app/ntfy-bridge.py:ro"
        "./assets/mm-provision.py:/app/mm-provision.py:ro"
        "./assets/push-relay.py:/app/push-relay.py:ro"
        "./assets/requirements-bridge.txt:/app/requirements.txt:ro"
        "./data/provision:/state"             # #2163 the filing rule's last-applied map and the reset ledger
      ];
      # #2163 mm-provision.py (alert channel groups, hidden channels, retired and agent bots) runs beside the bridge: same env,
      # same admin account; it waits for the bridge's own bootstrap, then reconciles every MM_PROVISION_INTERVAL seconds.
      entrypoint = [
        "/bin/sh" "-c"
        "pip install --quiet -r /app/requirements.txt && (python /app/mm-provision.py &) && (python /app/push-relay.py &) && exec python /app/ntfy-bridge.py"
      ];
      environment = {
        NTFY_URL                        = ntfyUrl;
        PUSH_PORT                       = toString pushPort;
        PUSH_UPSTREAM_URL               = buildJson.push.upstream_url;
        TOPICS                          = topicsCsv;
        # Sidebar category display names (data-driven, build.json#sidebar_categories).
        # ntfy-bridge.py reconciles existing categories to these on bootstrap:
        #   ntfy → Infra (#2163, the flat NTFY category is replaced by Infra / Websites / Apps), C3 → AGENTS, default "Channels" → "Projects".
        MM_SIDEBAR_CATEGORIES           = builtins.toJSON buildJson.sidebar_categories;
        # #2082 Cloud Chat Groups (data-driven, build.json#chat_groups): ensure_groups() bootstrap + /c3/publish routing.
        MM_CHAT_GROUPS                  = builtins.toJSON buildJson.chat_groups;
        # #2163 mm-provision.py (data-driven, build.json): the Infra / Websites / Apps categories, the hidden channels (General
        # group removed), the retired and the agent bots, and where the one alert channel list is read from.
        MM_ALERT_GROUPS                 = builtins.toJSON buildJson.alert_groups;
        MM_ALERT_CHANNELS_URL           = buildJson.alert_channels_url;
        MM_HIDDEN_CHANNELS              = builtins.toJSON buildJson.hidden_channels;
        # #2243 the original source feed of a channel (Channel Info RSS URL 1); the notify topic feeds follow it
        MM_CHANNEL_SOURCES              = builtins.toJSON (buildJson.channel_sources or {});
        MM_SIDEBAR_RESET                = builtins.toJSON buildJson.sidebar_reset;
        # #2457 one-time move of saved stock light themes to the fleet dark theme
        MM_THEME_MIGRATION              = builtins.toJSON (buildJson.theme_migration or {});
        # #2184 #2201 the declared alert routing (host channels, errors only, the Alerts layout) and the declared mesh peers
        # (container.mesh_peers, derived from mesh.json by cloudy-t-infra: every non-retired peer, never a hand list).
        MM_ALERT_ROUTING                = builtins.toJSON buildJson.alert_routing;
        MM_MESH_PEERS                   = builtins.toJSON (container.mesh_peers or []);
        # #2215 the channel tree (cloudy-t-infra notify-policy.json#chat_tree, derived into container.chat_tree): the flat category
        # projection mm-provision files every human user's sidebar by, and the cloud_chat/channel_tree preference Cloud Chat renders.
        MM_CHAT_TREE                    = builtins.toJSON (container.chat_tree or {});
        # #2201 the containers each host declares (c3 API, deploy.host of their build.json): a tier1 event for a container its host does not declare is a config warning, not a page
        MM_DECLARED_CONTAINERS_URL      = buildJson.declared_containers_url;
        MM_AGENT_BOTS                   = builtins.toJSON buildJson.agent_bots;
        # Mattermost now listens on ${selfWgIp}:${appPort} (WG-bind ONLY), so
        # the bots service must reach it via the WG IP too — localhost no
        # longer carries an mm listener.
        MM_URL                          = "http://${selfWgIp}:${toString appPort}";
        C3_API_URL                      = c3ApiUrl;
        C3_BIND_IP                      = selfWgIp;
        C3_PORT                         = toString c3Port;
        # #2243 Mattermost calls these back on every button press and slash command. Under host networking no resolver knows the
        # container name "mattermost-bots", so every poll vote failed: use the address the bridge binds (C3_BIND_IP).
        C3_ACTION_URL                   = "http://${selfWgIp}:${toString c3Port}/c3/action";
        C3_SLASH_URL                    = "http://${selfWgIp}:${toString c3Port}/c3";
        # #2087 polls: the poll button callback (Mattermost -> bridge) and the relay the votes are forwarded to (mesh; auth is C3_PUBLISH_TOKEN from .secrets).
        C3_POLL_URL                     = "http://${selfWgIp}:${toString c3Port}/c3/poll/vote";
        # #2103 (as P1a): the owned mesh record WITH its port. The port-less hub name answered 308 to https,
        # so the vote POST never reached the relay (urllib/requests do not re-POST a 308 with its bearer).
        C3BOT_RELAY_URL                 = "http://c3bot-relay.mesh.diegonmarcos.com:3119/c3bot-relay";
        AUTHELIA_OIDC_CLIENT_ID         = "mattermost-cc";
        AUTHELIA_OIDC_CLIENT_SECRET     = "\${AUTHELIA_OIDC_MATTERMOST_SECRET}";
        AUTHELIA_TOKEN_URL              = "https://auth.${base_domain}/api/oidc/token";
        # LLM backends JSON for ntfy-bridge.py's ensure_agents_llm_config() bootstrap.
        MM_AGENTS_LLM_BACKENDS          = agentsLlmBackends;
      };
      depends_on.mattermost = { condition = "service_started"; };
      deploy.resources = {
        limits       = { memory = "512M"; cpus = "1.0"; };
        reservations = { memory = "64M"; };
      };
    };
  };

  volumes = {
    mattermost_config         = {};
    mattermost_data           = {};
    mattermost_logs           = {};
    mattermost_postgres       = {};
  };
}
