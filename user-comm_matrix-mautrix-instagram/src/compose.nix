# compose.nix — pure attrset describing docker-compose.yml for mautrix Instagram.
{ buildJson, container, base_domain }:

let
  http = import ../../_shared/http-healthcheck.nix;
  self = container.services."matrix-mautrix-instagram";
  binariesImage = "ghcr.io/diegonmarcos/${buildJson.name}-binaries:latest";
in
{
  services = {
    mautrix-instagram = {
      image = binariesImage;
      container_name = buildJson.containers.app.container_name;
      # Published on the WG IP only (the homeserver calls back there); a bridge
      # network, not the host's, so the #2485 old-name alias exists.
      ports = [ "${self.ip}:${toString buildJson.ports.app}:${toString buildJson.ports.app}" ];
      networks.default.aliases = [ buildJson.containers.app.old_name ];
      env_file = [ ".secrets" ];
      healthcheck = http.http { ip = "127.0.0.1"; port = buildJson.ports.app; path = buildJson.health.path; };
      environment = {
        TZ = buildJson.timezone;
      };
      # The engine mounts the secrets of every service with a vault secrets.yaml; declared here too so the public render
      # (which cannot see the vault) equals the Ship render and dist/ does not drift.
      volumes = [
        "./data:/data"
        "./.secrets.d:/run/secrets:ro"
        "./.secrets.json:/run/secrets.json:ro"
      ];
        # mem_limit/mem_reservation are optional in build.json (only
        # mem_reservation is declared fleet-wide today). Reading them
        # unconditionally fails eval with "attribute ... missing".
      deploy.resources =
           { limits = { cpus = "1.0"; } // (if buildJson.resources ? mem_limit then { memory = buildJson.resources.mem_limit; } else {}); }
        // (if buildJson.resources ? mem_reservation then { reservations = { memory = buildJson.resources.mem_reservation; }; } else {});
    };
  };
}
