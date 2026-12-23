# compose.nix — pure attrset describing docker-compose.yml for cloudy-all-go-mcp.
# engine.nix serialises it via lib.generators.toYAML, merging compose-defaults.json.
#
# Shadow stage of ticket #1874: the Go port of the fleet MCP router runs beside the TypeScript cloudy-all-mcp on the
# same host, on its own port and container name. It is NOT in Caddy's path and no client dials it. No env_file and
# no secret: without ROUTER_BEARER it only reaches the children over their mesh endpoints (the public bearer
# fallback reports "no ROUTER_BEARER" exactly like the old router does without one), which is all list_servers /
# list_tools comparison needs. Port 3140 on the oci-apps WG IP.
#
# cloudy-all-parity-sampler (#1874): the same image with -sampler, a second service in this project. It dials both
# routers over the mesh (REF_URL = the TypeScript router on 3112, CAND_URL = this one on 3140), keeps its clock and log
# on a docker volume and serves the tally on 3141. Runs as root only to write the fresh named volume (every capability
# dropped, read-only root, 32 MB).
{ buildJson, container }:

let
  app  = buildJson.containers.app;
  bind = "${buildJson.bind_host}:${toString buildJson.ports.app}";
  bin  = "/usr/local/bin/${buildJson.docker.native_build.binary}";
in
{
  services = {
    cloudy-all-go-mcp = {
      image = "ghcr.io/diegonmarcos/${buildJson.name}-binaries:latest";
      container_name = app.container_name;
      network_mode = "host";
      read_only = true;
      command = [ bin "--http" ];
      environment = {
        PORT          = toString buildJson.ports.app;
        MCP_HTTP_HOST = buildJson.bind_host;
        TZ            = "Europe/Paris";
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

    cloudy-all-parity-sampler = {
      image = "ghcr.io/diegonmarcos/${buildJson.name}-binaries:latest";
      container_name = buildJson.containers.sampler.container_name;
      network_mode = "host";
      read_only = true;
      user = "0:0";
      cap_drop = [ "ALL" ];
      security_opt = [ "no-new-privileges:true" ];
      command = [ bin "-sampler" ];
      # The first round runs at start: without this, every redeploy sampled a candidate that was not listening yet,
      # logged connection-refused as a confirmed DIFF and restarted the 7-day clock.
      depends_on.cloudy-all-go-mcp.condition = "service_healthy";
      environment = {
        REF_URL           = "http://${buildJson.bind_host}:3112";
        CAND_URL          = "http://${bind}";
        LISTEN            = "${buildJson.bind_host}:${toString buildJson.ports.sampler}";
        SAMPLE_INTERVAL_S = "300";
        SAMPLER_DIR       = "/data";
        TZ                = "UTC";
      };
      volumes = [ "parity_data:/data" ];
      healthcheck = {
        test = [ "CMD" bin "-healthcheck" "http://${buildJson.bind_host}:${toString buildJson.ports.sampler}/health" ];
        interval     = "60s";
        timeout      = "10s";
        retries      = 3;
        start_period = "20s";
      };
      deploy.resources.limits.memory = "32M";
    };
  };

  volumes.parity_data = { name = "cloudy-all-parity-data"; };
}
