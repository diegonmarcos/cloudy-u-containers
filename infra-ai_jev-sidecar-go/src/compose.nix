# compose.nix — pure attrset describing docker-compose.yml for jev-sidecar-go.
# engine.nix serialises it via lib.generators.toYAML, merging compose-defaults.json.
#
# LIVE since the #1879 cutover: the Go jev-gate `serve` holds the sidecar port 10.0.0.6:3110 (host network, WG address only, no
# Caddy route) and the jev_sidecar_data volume the Python sidecar wrote (journal, answer cache, budget ledger), so a switch
# loses none of it; it runs as the uid:gid that owns those files. The Python jev-sidecar is the rollback on :3147.
{ buildJson, container }:

let
  app  = buildJson.containers.app;
  bind = "${buildJson.bind_host}:${toString buildJson.ports.app}";
  bin  = "/usr/local/bin/${buildJson.docker.native_build.binary}";
in
{
  services = {
    jev-sidecar-go = {
      image = "ghcr.io/diegonmarcos/${buildJson.name}-binaries:latest";
      container_name = app.container_name;
      network_mode = "host";
      read_only = true;
      command = [ bin "serve" ];
      user = "10001:999";
      volumes = [ "jev_sidecar_data:/home/appuser" ];
      environment = {
        PORT = toString buildJson.ports.app;
        TZ   = "Europe/Paris";
        HOME = "/home/appuser";
        JEV_GATE_BIND = "10.0.0.6";
        JEV_GATE_PORT = toString buildJson.ports.app;
        # #2344: every decision goes through the C3 ML Routing gateway; this service holds no provider key.
        JEV_GATE_GATEWAY_ONLY = "1";
      };
      healthcheck = {
        # distroless: no shell or curl; the binary probes itself.
        test = [ "CMD" bin "healthcheck" "http://${bind}/health" ];
        interval     = "30s";
        timeout      = "10s";
        retries      = 3;
        start_period = "20s";
      };
      deploy.resources =
           (if buildJson.resources ? mem_limit       then { limits       = { memory = buildJson.resources.mem_limit; };       } else {})
        // (if buildJson.resources ? mem_reservation then { reservations = { memory = buildJson.resources.mem_reservation; }; } else {});
    };
  };
  # The volume belongs to the jev-sidecar compose project (name jev-sidecar-data); shared, never recreated here.
  volumes.jev_sidecar_data = { external = true; name = "jev-sidecar-data"; };
}
