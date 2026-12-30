# compose.nix — docker-compose spec for filebrowser (Type B, wrap upstream)
# engine.nix serialises this attrset via lib.generators.toYAML and deep-merges
# _shared/compose-defaults.json into every service.
{ buildJson, container }:

let
  svc           = container.services;
  app           = buildJson.containers.app;
  binariesImage = "ghcr.io/diegonmarcos/${buildJson.name}-binaries:latest";
in
{
  services = {
    filebrowser = {
      image          = binariesImage;
      container_name = app.container_name;
      # #2485 the old name keeps resolving on the compose network; volumes are project-scoped and unchanged
      networks.default.aliases = [ app.old_name ];
      ports = [
        "${svc.filebrowser.ip}:${toString buildJson.ports.app}:8080"
      ];
      dns = [ svc.filebrowser.ip ];
      # SSO (#1147): converge auth.method from FB_PROXY_AUTH (unset = untouched), then hand over to the
      # image's own /init.sh. See templates/fb-proxy-auth.sh.tpl.
      entrypoint = [ "tini" "--" "sh" "/fb-proxy-auth.sh" ];
      volumes = [
        "filebrowser_data:/srv"
        "filebrowser_db:/database"
        "filebrowser_config:/config"
        "./configs/fb-proxy-auth.sh:/fb-proxy-auth.sh:ro"
      ];
      environment = {
        PUID        = "1000";
        PGID        = "1000";
        FB_DATABASE = "/database/filebrowser.db";
        FB_CONFIG   = "/config/settings.json";
        FB_ROOT     = "/srv";
        FB_NOAUTH   = "false";
        FB_LOG      = "stdout";
        FB_PORT     = "8080";
        FB_PROXY_AUTH = "\${FILEBROWSER_PROXY_AUTH:-}";
      };
      healthcheck = {
        test     = [ "CMD" "wget" "-q" "--spider" "http://localhost:8080/health" ];
        interval = "30s";
        timeout  = "10s";
        retries  = 3;
      };
    };
  };
  volumes = {
    filebrowser_data   = {};
    filebrowser_db     = {};
    filebrowser_config = {};
  };
}
