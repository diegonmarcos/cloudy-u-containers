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
          extraYaml = "    pids_limit: 256\n    mem_limit: ${resources.mem_limit}";
          ports = ["${toString config.port}:5000"];
          volumes = ["alerts-data:/data"];
          environment = [
            "DB_PATH=/data/alerts.db"
            "NTFY_URL=https://rss.diegonmarcos.com"
            "LOG_LEVEL=info"
          ];
          networks = [];
          healthcheck = {
            test = ''["CMD-SHELL", "python -c \"import urllib.request; urllib.request.urlopen('http://localhost:5000/api/health')\""]'';
            interval = "30s";
            timeout = "10s";
            retries = 3;
          };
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
