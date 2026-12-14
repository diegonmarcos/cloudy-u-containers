# compose.nix — pure attrset describing docker-compose.yml for cloudy-all-go-api.
# engine.nix serialises it via lib.generators.toYAML, merging compose-defaults.json.
#
# Shadow stage of ticket #1882: the Go port of the C3 Services gateway runs beside the Node cloudy-all-api on the same
# host, on its own port and container name. It is NOT in Caddy's path and no client dials it. No env_file and no
# secret: the upstream tokens belong to the switch-over, so the token-carrying routes answer as the Node service does with
# no token set. Port 8096 on the oci-apps WG IP.
{ buildJson, container }:

let
  app  = buildJson.containers.app;
  bind = "${buildJson.bind_host}:${toString buildJson.ports.app}";
  bin  = "/usr/local/bin/${buildJson.docker.native_build.binary}";
in
{
  services = {
    cloudy-all-go-api = {
      image = "ghcr.io/diegonmarcos/${buildJson.name}-binaries:latest";
      container_name = app.container_name;
      network_mode = "host";
      read_only = true;
      command = [ bin ];
      environment = {
        PORT = toString buildJson.ports.app;
        HOST = buildJson.bind_host;
        TZ   = "Europe/Paris";
      };
      healthcheck = {
        # distroless: no shell or curl; the binary probes itself.
        test = [ "CMD" bin "-healthcheck" "http://${bind}/health" ];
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
}
