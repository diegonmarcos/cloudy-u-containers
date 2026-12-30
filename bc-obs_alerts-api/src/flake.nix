{
  description = "Alerts API - Security alert aggregation service";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-24.11";
  };

  outputs = { self, nixpkgs }: let
    forAllSystems = nixpkgs.lib.genAttrs [ "x86_64-linux" "aarch64-linux" ];

    config = {
      container_name = "alerts-api";
      port = 5000;
    };

    title = "Alerts API - Security alert aggregation service";
    # #2340: the declared memory budget (build.json), never a number here.
    resources = (builtins.fromJSON (builtins.readFile ../build.json)).resources;
    docker = import ../../_shared/docker.nix;

    mkDockerCompose = pkgs: docker.mkCompose pkgs {
      banner = docker.banner "~/git/cloud-t-infra/a_solutions/bc-obs_alerts-api/src/flake.nix";
      services = {
        alerts-api = docker.mkService {
          name = "alerts-api";
          image = "ghcr.io/diegonmarcos/alerts-api:latest";
          build = ".";
          container_name = config.container_name;
          cpuLimit = "0.1";
          memReservation = resources.mem_reservation;
          # mkService emits no ceiling by itself (memLimit is inert there). Compose refuses a top-level mem_limit beside
          # deploy.resources.limits, so the pids guard is top-level too (pidsLimit = 0 drops the limits block).
          pidsLimit = 0;
          # #2486 the healthcheck is one bash process, not a python interpreter, on the micro-host timing. It is here because
          # mkService renders only the classic keys and start_interval is needed (first check within seconds of start).
          extraYaml = "    pids_limit: 256\n    mem_limit: ${resources.mem_limit}\n    healthcheck: ${builtins.toJSON (
            (import ../../_shared/http-healthcheck.nix).http { ip = "127.0.0.1"; port = config.port; path = "/api/health"; })}";
          ports = ["${toString config.port}:5000"];
          volumes = ["alerts-data:/data"];
          environment = [
            "DB_PATH=/data/alerts.db"
            "NTFY_URL=https://rss.diegonmarcos.com"
            "LOG_LEVEL=info"
          ];
          networks = [];
          allowPublicPorts = true;
        };
      };
      volumes = {
        alerts-data = {};
      };
    };

  in {
    packages = forAllSystems (system: let
      pkgs = nixpkgs.legacyPackages.${system};
    in let
      defaultPkg = pkgs.runCommand "alerts-api-configs" {} ''
        mkdir -p $out/app
        cp ${mkDockerCompose pkgs} $out/docker-compose.yml
        cp ${./Dockerfile} $out/Dockerfile
        cp ${./requirements.txt} $out/requirements.txt
        cp ${./app/main.py} $out/app/main.py
      '';
    in {
      default = defaultPkg;
      docs = docker.mkDocs pkgs { inherit title config defaultPkg; };
    });
  };
}
