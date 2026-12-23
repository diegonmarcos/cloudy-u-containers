# compose.nix — pure attrset describing docker-compose.yml for capital-stack-news-gdelt-go-api.
# engine.nix serialises it via lib.generators.toYAML, merging compose-defaults.json.
#
# LIVE since the #1882 cutover: it serves 10.0.0.6:3019 (the port every route and alias of the Node news-gdelt resolves to) on
# that service's cache volume. The Node service is held (build.ship_hold) as the rollback.
{ buildJson, container }:

let
  app  = buildJson.containers.app;
  bind = "${buildJson.bind_host}:${toString buildJson.ports.app}";
  bin  = "/usr/local/bin/${buildJson.docker.native_build.binary}";
in
{
  services = {
    capital-stack-news-gdelt-go-api = {
      image = "ghcr.io/diegonmarcos/${buildJson.name}-binaries:latest";
      container_name = app.container_name;
      network_mode = "host";
      read_only = true;
      command = [ bin  ];
      # the cache files on the volume are root-owned
      user = "0:0";
      volumes = [ "news_gdelt_cache:/cache" ];
      tmpfs = [ "/tmp:size=16m" ];
      environment = {
        PORT = toString buildJson.ports.app;
        TZ   = "Europe/Paris";
        MCP_HTTP_HOST = "10.0.0.6";
        CACHE_DIR = "/cache";
        FETCH_INTERVAL = "900";
        BASE_PATH = "/news";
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
  volumes.news_gdelt_cache = { external = true; name = "news-gdelt_news_gdelt_cache"; };
}
