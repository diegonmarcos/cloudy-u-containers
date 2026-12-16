# compose.nix — antigravity (agy) web terminal (#2128): ttyd on loopback behind oauth2-proxy (Google provider, one allowed email).
#   - Own Dockerfile (nativeBuild.dockerfile), multi-arch; built for arm64 by the Ship and published as antigravity-binaries.
#   - Host network (dockerd runs iptables:false: a bridge network has no outbound internet, and the terminal needs git/npm/the
#     agy CLI), so every listener is declared: oauth2-proxy binds the oci-apps WireGuard address only (mesh direct-dial rule,
#     #1104) on ports.app, ttyd binds 127.0.0.1:ports.ttyd_loopback (unique on the VM; 7681 is taken).
#   - The container is a shell for the owner, on the host network: every capability is dropped except the few a root shell needs
#     for files it owns; no-new-privileges comes from the fleet defaults.
#   - OAUTH_CLIENT_ID, OAUTH_CLIENT_SECRET, COOKIE_SECRET, ALLOWED_EMAIL come from the vault (src/secrets*.yaml, overlaid by the
#     Ship, decrypted to .secrets). Declared explicitly and required: compose refuses to start when .secrets is absent.
{ buildJson, container }:

let
  app  = buildJson.containers.app;
  port = toString buildJson.ports.app;
  bind = buildJson.runtime.wg_bind;
in
{
  services = {
    antigravity = {
      image          = app.image;
      container_name = app.container_name;
      restart        = "unless-stopped";
      network_mode   = "host";
      env_file       = [ ".secrets" ];
      # The Ship render (vault overlaid) auto-adds these two mounts; declaring them keeps the public render identical.
      volumes = app.volumes ++ [
        "./.secrets.d:/run/secrets:ro"
        "./.secrets.json:/run/secrets.json:ro"
      ];
      environment = {
        PORT      = port;
        HTTP_HOST = bind;
        TTYD_PORT = toString buildJson.ports.ttyd_loopback;
        TZ        = buildJson.timezone or "Europe/Paris";
      };
      cap_drop = [ "ALL" ];
      cap_add  = [ "CHOWN" "DAC_OVERRIDE" "FOWNER" "SETUID" "SETGID" "KILL" ];
      deploy.resources = {
        limits       = { memory = app.resources.mem_limit; pids = app.resources.pids_limit; };
        reservations = { memory = app.resources.mem_reservation; };
      };
      # oauth2-proxy answers /ping with 200 and no auth: the same probe the declared health path names.
      healthcheck = {
        test         = [ "CMD" "curl" "-fsS" "http://${bind}:${port}/ping" ];
        interval     = "30s";
        timeout      = "10s";
        retries      = 3;
        start_period = "30s";
      };
    };
  };
  volumes = {
    antigravity_persist = { };
  };
}
