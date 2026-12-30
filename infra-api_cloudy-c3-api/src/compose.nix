# compose.nix — docker-compose spec for c3-infra-api (Type A own-code)
# engine.nix serialises this attrset via lib.generators.toYAML and merges
# compose-defaults.json into every service.
{ buildJson, container }:

let
  svc = container.services;
  app = buildJson.containers.app;
  binariesImage = "ghcr.io/diegonmarcos/${buildJson.name}-binaries:latest";
  vmIp = svc."c3-infra-api".ip or "10.0.0.6";  # oci-apps WG IP
  port = toString buildJson.ports.app;
  extraBinds = buildJson.extra_binds or [ ]; # #2129 more mesh addresses to listen on (wg-public 10.1.0.4)

  # base_domain derived from proxy parent_domain
  # e.g. "api.diegonmarcos.com" → "diegonmarcos.com"
  parent_domain = buildJson.proxy.primary.parent_domain;
  base_domain =
    let parts = builtins.filter (s: s != "") (builtins.split "\\." parent_domain);
        str = builtins.filter builtins.isString parts;
    in builtins.concatStringsSep "." (builtins.tail str);
  auth_domain = "auth.${base_domain}";
  auth_token_url = "https://${auth_domain}/api/oidc/token";
in
{
  services = {
    c3-infra-api = {
      image = binariesImage;
      container_name = app.container_name;
      network_mode = "host";
      env_file = [ ".secrets" ];
      environment = {
        HOST = vmIp;
        PORT = port;
        HOST_EXTRA = builtins.concatStringsSep "," extraBinds;
        NODE_ENV = "production";
        GIT_BASE = "/root/git";
        AUTHELIA_OIDC_CLIENT_ID = "c3-infra-api"; # #1450: the Authelia OIDC client keeps its pre-rebrand id
        AUTHELIA_OIDC_CLIENT_SECRET = "\${AUTHELIA_OIDC_C3_MCP_SECRET}";
        AUTHELIA_TOKEN_URL = auth_token_url;
        RESEND_API_KEY = "\${RESEND_API_KEY}";
        CF_API_KEY = "\${CF_API_KEY}";
        CF_API_EMAIL = "\${CF_API_EMAIL}";
        PATH = "/usr/local/nix-bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
        REPO_SYNC = "off";
        # #2486 the host classes: how often the poller probes each host (micro hosts less often).
        C3_HOST_CLASSES = builtins.toJSON (builtins.fromJSON (builtins.readFile ../../_shared/host-classes.json));
        # #1875 shadow: replay read-only ssh calls on the c3-execd sidecar (loopback, host network).
        # Off if the sidecar is down: the replay logs an ERROR line and the legacy answer is returned.
        C3_EXECD_URL = "http://127.0.0.1:4187";
        C3_EXECD_TOKEN_FILE = "/run/c3-execd/token";
        C3_EXECD_SHADOW_STATE = "/app/data/execd-shadow.json"; # the MATCH/MISMATCH tally, on c3_data: survives redeploys
      };
      volumes = [
        "/opt/ssh-keys/c3-infra-api:/root/.ssh:ro" # #1450: the host state dir keeps its old name
        "/nix/store:/nix/store:ro"
        "/home/ubuntu/.nix-profile/bin:/usr/local/nix-bin:ro"
        "~/.config/gcloud:/root/.config/gcloud"
        "/run/c3-execd:/run/c3-execd:ro" # #1875: the sidecar's generated token lives here
        "octocode_repos:/root/git"
        "c3_public_logs:/app/public/logs"
        # Personal data (names/emails/phones), one file per install id. A named
        # volume so an erasure is a real unlink that survives redeploys, rather
        # than a record that reappears when the container is recreated.
        "c3_fleet_profiles:/app/data/fleet-profiles"
        # #2201 the C3 data dir (c3.db: deploy history, health history, incidents; cache; ai-usage). It lived in the container layer, so every
        # redeploy started the deploy history empty and renumbered its ids; a named volume carries it across redeploys.
        "c3_data:/app/data"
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
    octocode_repos = { name = "octocode_repos"; };
    c3_public_logs = { name = "c3-infra-api_c3_public_logs"; }; # #1450: pinned to the existing VM volume
    c3_fleet_profiles = { name = "c3-infra-api_c3_fleet_profiles"; }; # #1450: pinned to the existing VM volume
    c3_data = { name = "c3-infra-api_c3_data"; }; # #2201: db dir, same pinned-name pattern
  };
}
