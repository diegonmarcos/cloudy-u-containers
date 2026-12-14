# compose.nix — am-api (#2098), the single writer of the Agents Memory store.
# engine.nix serialises this via lib.generators.toYAML, merging compose-defaults.json, and splices the shared git
# tree (writable: agent.git_tree_writable) with its git contract and the AGENT_MEMORY_* env from agent-memory.nix.
#
# WG-ONLY: host network, listener bound to the oci-apps WireGuard IP (10.0.0.6), reachable from the mesh and from
# the c3-pvt edge, never public directly. Secrets (GH_TOKEN for the push, AM_PROPOSE_TOKEN, AM_LIFECYCLE_TOKEN) come
# from the container's own sops material (env_file .secrets). The semantic vector cache lives on am_api_data.
{ buildJson, container }:

let
  app = buildJson.containers.app;
  svc = container.services or {};
  wgIp = svc."am-api".ip or "10.0.0.6";
  port = toString buildJson.ports.app;
  binariesImage = "ghcr.io/diegonmarcos/${buildJson.name}-binaries:latest";
in
{
  services = {
    am-api = {
      image = binariesImage;
      container_name = app.container_name;
      network_mode = "host";
      env_file = [ ".secrets" ];
      environment = {
        PORT = port;
        BIND_HOST = wgIp;
        AM_DATA = "/data";
        NODE_ENV = "production";
      };
      volumes = [ "am_api_data:/data" ];
      healthcheck = {
        test = [
          "CMD-SHELL"
          ("node -e \"require('http').get('http://${wgIp}:${port}/health',"
            + "r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))\"")
        ];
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
  volumes = {
    am_api_data = { name = "am-api-data"; };
  };
}
