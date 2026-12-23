# compose.nix — docker-compose spec for http-to-smtp-proxy-api (Type A)
{ buildJson, container }:

let
  svc = container.services;
  app = buildJson.containers.app;
  binariesImage = "ghcr.io/diegonmarcos/${buildJson.name}-binaries:latest";
in
{
  services = {
    http-to-smtp-proxy-api = {
      image = binariesImage;
      container_name = app.container_name;
      restart = "no";
      # 0.4 MiB resident on gcp-proxy (944 MB VM): size the ceiling to the
      # workload, not the api category default (2G).
      # #1898: 0.4 MiB measured; 32M ceiling, memswap == memory.
      memswap_limit = "32M";
      deploy.resources.limits.memory = "32M";
      network_mode = "host";
      env_file = [ ".secrets" ];
      environment = {
        # Primary delivery: Maddy on the standard :25 (host network on
        # oci-mail). Maddy stays fully operational — receives + serves
        # IMAP/SMTPS for legacy clients and historical mail.
        SMTP_HOST = "10.0.0.3";
        SMTP_PORT = "25";
        # #1450 keys the lookup by the renamed service; the old name is a legacy alias (build-*.json legacy_aliases), never a
        # services key. gen-configs drops an enabled=false service from container.services (decommissioned 2026-05-21,
        # #2063 retired from gcp-proxy), so the declared gcp-proxy WG address of the last render stands in, like every
        # other compose.nix (`svc."<name>".ip or "<host WG IP>"`). The lookup without a default broke render-dist 51266398977.
        LISTEN_HOST = svc."cloudy-mail-http-to-smtp-api".ip or "10.0.0.1";
        LISTEN_PORT = toString buildJson.ports.app;
        # Shadow (parallel) delivery: Stalwart on :2025. Stalwart is the
        # JMAP backend — receives the same email in parallel so JMAP
        # clients (LTT.rs, cypht) see it too. Sieve rules run there
        # independent of Maddy's filtering.
        SMTP_SHADOW_HOST = "10.0.0.3";
        SMTP_SHADOW_PORT = "2025";
      };
    };
  };
}
