# compose.nix — docker-compose spec for cloud-infra-mcp (Type A, own Node/TS code)
{ buildJson, container }:

let
  svc = container.services;
  app = buildJson.containers.app;
  image = "ghcr.io/diegonmarcos/${buildJson.name}:latest";
  port = toString buildJson.ports.app;
  healthPath = buildJson.health.path;
  mattermostUrl = buildJson.env_config.mattermost_url;
  daguUrl = "http://${svc.dagu.ip}:${toString svc.dagu.ports.app}";
  giteaUrl = "http://${svc.gitea.ip}:${toString svc.gitea.ports.app}";
  # WG IP from cloud-data — passed to bindHost() so the listener does NOT
  # default to 0.0.0.0 (which would expose every interface). host network
  # mode means binding to the WG IP keeps the service on the WG mesh only.
  vmIp = svc."cloud-infra-mcp".ip or "10.0.0.6";
in
{
  services = {
    cloud-infra-mcp = {
      image = image;
      container_name = app.container_name;
      network_mode = "host";
      init = buildJson.runtime.init or false;
      # Override fleet default pids=256 via deploy.resources (compose-defaults.json).
      # Using pids_limit conflicts with deploy.resources.limits.pids in compose v3.
      deploy.resources.limits.pids = buildJson.runtime.pids_limit or 256;
      # #1641: memory budget from build.json containers.app.resources (the ONE declaration).
      # No restart policy here on purpose (fleet default "no" is kept, owner policy): the
      # container stays up because it is OOM-protected (runtime.oom_score_adj, applied by
      # _shared/oom-priority.nix) and has headroom, and comes back at boot via container-init.
      deploy.resources.limits.memory = app.resources.mem_limit;
      deploy.resources.reservations.memory = app.resources.mem_reservation;
      env_file = [ ".secrets" ];
      environment = {
        NODE_ENV = "production";
        GIT_BASE = "/root/git";
        MM_URL = mattermostUrl;
        # #2082 chat mirror: the bridge's /c3/publish (mesh). C3_PUBLISH_TOKEN arrives through .secrets, never through this block.
        C3_CHAT_PUBLISH_URL = buildJson.env_config.chat_publish_url;
        DAGU_API = daguUrl;
        # #2404 gitea.tokens: GITEA_ADMIN_USER/PASSWORD arrive through .secrets (build.json secrets_from).
        GITEA_URL = giteaUrl;
        MCP_HTTP_PORT = port;
        # Non-secret operator chat id for devops.telegram.* tools (dedicated
        # @Cloud_bot_C3_Infra_bot). Bot token itself comes from .secrets.
        C3_TELEGRAM_CHAT_ID = "6431508617";
        # bindHost() reads MCP_HTTP_HOST. Defaults to 127.0.0.1 in source.
        # WG IP keeps the listener confined to the WG mesh on host network.
        MCP_HTTP_HOST = vmIp;
        PATH = "/usr/local/nix-bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
        # entrypoint.sh sets HOME=/tmp/c3-home for SSH, which makes gcloud
        # look at /tmp/c3-home/.config/gcloud (empty) and fail with
        # "You do not currently have an active account selected".
        # CLOUDSDK_CONFIG pins gcloud to the mounted creds regardless of HOME.
        CLOUDSDK_CONFIG = "/root/.config/gcloud";
        # #1495 peers-control (merged from cloudy-android-mcp): the phones this server dials. Every alias MUST be a build.json
        # ssh.phones[].alias (test/test-superapp-hosts.sh). Order = default dial order before any phone has answered. Mesh only.
        # SUPERAPP_FLEET_TOKEN arrives through .secrets, never through this block.
        SUPERAPP_PHONES = "samsung-a37,samsung-s21-plus";
        # #2051 peers.* device tools reach each phone's mesh gateway first (mcp/peers/device.ts
        # viaMesh: Cloud C3 Webserver :8004, /ipc/<app>/<route>, fleet bearer), the ssh doors last.
        # Same origins as mcp/peers/mesh-peers.json (generated from the WireGuard membership).
        SUPERAPP_MESH_URLS = "samsung-a37=http://10.0.0.10:8004,samsung-s21-plus=http://10.0.0.9:8004";
      };
      volumes = [
        "/opt/ssh-keys/${app.container_name}:/root/.ssh:ro"
        "/nix/store:/nix/store:ro"
        "/home/ubuntu/.nix-profile/bin:/usr/local/nix-bin:ro"
        "~/.config/gcloud:/root/.config/gcloud"
        "octocode_repos:/root/git"
        # The Ship render (vault overlaid) auto-adds these two mounts; declared so the public render matches it (no dist drift).
        "./.secrets.d:/run/secrets:ro"
        "./.secrets.json:/run/secrets.json:ro"
      ];
      healthcheck = {
        test = [
          "CMD-SHELL"
          "curl -so /dev/null -w '%{http_code}' http://${vmIp}:${port}${healthPath} | grep -qE '^[2-4]' || exit 1"
        ];
        interval = "30s";
        timeout = "10s";
        retries = 3;
        start_period = "15s";
      };
    };
  };

  volumes = {
    octocode_repos = {
      name = "octocode_repos";
    };
  };
}
