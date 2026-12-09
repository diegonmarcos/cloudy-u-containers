# compose.nix — pure attrset describing docker-compose.yml for c3bot-relay-go.
# engine.nix serialises it via lib.generators.toYAML, merging compose-defaults.json.
#
# Shadow stage of ticket #1873: the Go port runs beside the Node c3bot-relay on the same host, on its own port, with its
# own container name and its own (tmpfs) state. It is NOT in Caddy's path and no client dials it. SHADOW_EPHEMERAL=1:
# random per-process bearer and webhook secret, bot token ignored, so it never reads the live relay's queue, never talks
# to Telegram and never claims a lease on the live relay. No env_file, no secret mount. Port 3129 on the oci-apps WG IP.
{ buildJson, container }:

let
  app  = buildJson.containers.app;
  bind = "${buildJson.bind_host}:${toString buildJson.ports.app}";
  bin  = "/usr/local/bin/${buildJson.docker.native_build.binary}";
  # #1873 cutover: stage "live" (build.json) = real secrets, the Node relay's state volume, failover tick on.
  # Any other stage (or none) keeps the shadow exactly as it was: ephemeral secrets, tmpfs state, self-check loop.
  live = (buildJson.stage or "shadow") == "live";
  co   = buildJson.cutover or {};
in
{
  services = {
    c3bot-relay-go = {
      image = "ghcr.io/diegonmarcos/${buildJson.name}-binaries:latest";
      container_name = app.container_name;
      network_mode = "host";
      read_only = true;
      command = [ bin "-listen" bind ];
    } // (if live then {
      # Live: the decrypted .secrets of the infra-ops_c3bot-relay deploy dir (same vault entry, one copy of the Bot A
      # credential on disk) and the Node relay's state volume, written as the node user (uid 1000) that owns it, so the
      # ring, cursor and dedupe keys carry over in both directions (parity/handover_test.go).
      env_file = [ co.secrets_env_file ];
      user     = co.state_uid;
      volumes  = [ "c3bot_relay_state:/state" ];
      # The Ship deploys services of one VM in parallel: if this container starts while the Node relay is still bound
      # to 3119 (it moves to its standby port in the same Ship), the listen fails and the process exits 1. Docker then
      # restarts it with backoff (100 ms doubling, capped) until the port is free, instead of the fleet default "no".
      restart  = "on-failure:30";
    } else {
      # Writable state for the nonroot user without a volume the generated Dockerfile would have to pre-create.
      tmpfs = [ "/state:uid=65532,gid=65532,mode=0700,size=16m" ];
    }) // {
      environment = (if live then {
        RELAY_STATE_FILE      = co.state_file;
        C3BOT_WEBHOOK_URL     = co.webhook_url;
        HEALTH_WINDOW_S       = toString app.limits.health_window_s;
        CHECK_INTERVAL_S      = toString app.limits.check_interval_s;
      } else {
        SHADOW_EPHEMERAL      = "1";
        SHADOW_CHECK_INTERVAL = "1h";
        RELAY_STATE_FILE      = "/state/state.json";
      }) // {
        PORT                  = toString buildJson.ports.app;
        HTTP_HOST             = buildJson.bind_host;
        TZ                    = "Europe/Paris";
        BASE_PATH             = "/c3bot-relay";
        BUFFER_SIZE           = toString app.limits.buffer_size;
        MAX_CLIENTS           = toString app.limits.max_clients;
        POLL_MAX_WAIT_S       = toString app.limits.poll_max_wait_s;
        C3BOT_ALLOWED_FROM    = app.limits.allowed_from;
      };
      healthcheck = {
        # distroless: no shell or curl; the binary probes itself.
        test = [ "CMD" bin "-healthcheck" "http://${bind}/health" ];
        interval     = "60s";
        timeout      = "30s";
        retries      = 3;
        start_period = "30s";
      };
      deploy.resources =
           (if buildJson.resources ? mem_limit       then { limits       = { memory = buildJson.resources.mem_limit; };       } else {})
        // (if buildJson.resources ? mem_reservation then { reservations = { memory = buildJson.resources.mem_reservation; }; } else {});
    };
  };
} // (if live then {
  # The Node relay's volume (project "c3bot-relay" = basename of its remote_path), shared, never re-created here.
  volumes.c3bot_relay_state = { external = true; name = co.state_volume; };
} else {})
