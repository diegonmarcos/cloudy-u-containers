# compose.nix — docker-compose spec for news-gdelt (Type A own-code)
# engine.nix serialises this attrset via lib.generators.toYAML and merges
# compose-defaults.json into every service.
{ buildJson, container }:

let
  svc = container.services;
  app = buildJson.containers.app;
  binariesImage = "ghcr.io/diegonmarcos/${buildJson.name}-binaries:latest";
  vmIp = svc."news-gdelt".ip or "10.0.0.6";  # oci-apps WG IP
  port = toString buildJson.ports.app;
in
{
  services = {
    # #1882: the named volume's files were root-owned, so the app could read but not write them, and once no -wal file was
    # left it could not open the database (SQLITE_READONLY_DIRECTORY). Docker never re-owns an existing volume: a one-shot
    # root repair runs before the app on every deploy (same pattern as user-data_cloudy-browser-scrapper-api, #824).
    # `$$` = compose escape for a literal `$`.
    news-gdelt-volume-owner = {
      image = "busybox:1.37";
      container_name = "news-gdelt-volume-owner";
      user = "0:0";
      restart = "no";
      network_mode = "none";
      volumes = [ "news_gdelt_cache:/v/cache" ];
      command = [ "sh" "-c" "set -eu; chown -R 1000:1000 /v/cache; left=$$(find /v/cache ! -user 1000 | wc -l); echo \"[news-gdelt-volume-owner] wrong-owner paths left=$$left\"; [ \"$$left\" -eq 0 ]" ];
    };
    news-gdelt = {
      image = binariesImage;
      container_name = app.container_name;
      network_mode = "host";
      # #1882: a fixed non-root uid, the owner of news_gdelt_cache (news-gdelt-volume-owner sets it before every start).
      user = "1000:1000";
      cap_drop = [ "ALL" ];
      security_opt = [ "no-new-privileges:true" ];
      depends_on = { news-gdelt-volume-owner = { condition = "service_completed_successfully"; }; };
      environment = {
        NODE_ENV = "production";
        CACHE_DIR = "/app/cache";
        FETCH_INTERVAL = "900";
        TZ = buildJson.timezone;
        BASE_PATH = "/news";
        PORT = port;
        # bindHost() reads MCP_HTTP_HOST. Source defaults to 127.0.0.1.
        # WG IP keeps the listener confined to the WG mesh on host network.
        MCP_HTTP_HOST = vmIp;
      };
      volumes = [
        "news_gdelt_cache:/app/cache"
      ];
      healthcheck = {
        test = [
          "CMD-SHELL"
          "curl -fsS http://${vmIp}:${port}/health >/dev/null 2>&1 || exit 1"
        ];
        interval = "30s";
        timeout = "10s";
        retries = 3;
        start_period = "15s";
      };
    };
  };
  volumes = {
    news_gdelt_cache = { name = "news-gdelt_news_gdelt_cache"; }; # #1450: pinned to the existing VM volume
  };
}
