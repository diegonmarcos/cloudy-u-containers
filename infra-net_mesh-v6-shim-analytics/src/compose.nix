# compose.nix — docker-compose for mesh-v6-shim (#2178).
# engine.nix serialises via lib.generators.toYAML, merging compose-defaults.json.
#
# Host network, because it must see the VM's listeners (ss) and listen on the wg0 ULA. It publishes no port itself: each relay is a
# socat started at runtime for a port some service already serves on the VM's mesh IPv4. No docker.sock, no volumes, no secrets.
{ buildJson, container }:

let
  app = buildJson.containers.app;
  rt = buildJson.runtime;
in
{
  services = {
    mesh-v6-shim = {
      image          = "ghcr.io/diegonmarcos/${buildJson.name}-binaries:latest";
      container_name = app.container_name;
      network_mode   = "host";
      restart        = "unless-stopped";
      environment = {
        TZ       = buildJson.timezone;
        MESH_V4  = rt.mesh_v4;
        MESH_V6  = rt.mesh_v6;
        INTERVAL = "30";
      };
      healthcheck = {
        test     = [ "CMD" "test" "-d" "/run/mesh-v6-shim" ];
        interval = "1m";
        timeout  = "5s";
        retries  = 3;
        start_period = "30s";
      };
      deploy.resources =
           { limits = { cpus = "0.10"; memory = buildJson.resources.mem_limit; }; }
        // (if buildJson.resources ? mem_reservation then { reservations = { memory = buildJson.resources.mem_reservation; }; } else {});
    };
  };
}
