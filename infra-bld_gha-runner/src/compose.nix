# compose.nix — GHA self-hosted runners on oci-apps (ARM64).
# No port/proxy — purely outbound. Two groups, both from build.json.gha:
#  1. registrations[]  the original PERSISTENT runners (one per repo; personal accounts have no org runners, so each repo needs
#     its own registration; all share one ACCESS_TOKEN). Untouched by #2166.
#  2. ship.registrations[]  (#2166 step 4) EPHEMERAL runners for Deploy and mesh-probe jobs: `replicas` containers per repo, one
#     job each, then the container restarts and registers afresh. Toolchain image gha-runner-ship, built in CI from the
#     dockerfile_inline below (step_compose_build pushes it; the VM only pulls).
# ACCESS_TOKEN: GitHub classic PAT (repo scope) in src/secrets.yaml (sops). Never printed.
{ buildJson, container }:

let
  inherit (builtins) listToAttrs genList concatLists map;
  app = buildJson.containers.app;
  gha = buildJson.gha;
  ship = gha.ship;

  mkRunner = reg: {
    name = reg.runner_name;
    value = {
      image = app.image;
      container_name = reg.container_name or reg.runner_name;
      restart = "always";
      network_mode = "host";
      env_file = [ ".secrets" ];
      environment = {
        REPO_URL        = reg.repo_url;
        RUNNER_NAME     = reg.runner_name;
        LABELS          = gha.labels;
        RUNNER_WORKDIR  = gha.runner_workdir;
        RUNNER_SCOPE    = "repo";
        EPHEMERAL       = "false";
      };
      volumes = [
        "/var/run/docker.sock:/var/run/docker.sock"
        "./work-${reg.runner_name}:/tmp/runner/work"
      ];
      # Data-driven limits (build.json containers.app). octocode FastEmbed+GraphRAG
      # needs well over 4G — 4G OOM-killed the index (rc=137). cpus caps it at 3 of
      # 4 cores so the indexer can never starve the host (freeze-safety in-container).
      deploy.resources = {
        limits       = { memory = app.mem_limit or "16G"; cpus = app.cpus or "3.0"; };
        reservations = { memory = "256M"; };
      };
    };
  };

  # The toolchain the Deploy / mesh-probe jobs need on the runner itself (the engine's own tools run in the cloud-builder image
  # the job pulls through the host docker socket). No ENTRYPOINT/CMD override: the upstream runner entrypoint stays.
  shipDockerfileRaw = ''
    FROM myoung34/github-runner:ubuntu-noble
    USER root
    RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
          jq rsync zstd age python3 python3-yaml openssh-client xz-utils unzip ca-certificates curl git gnupg \
        && rm -rf /var/lib/apt/lists/*
    ARG NODE_VERSION=22.12.0
    ARG SOPS_VERSION=3.9.2
    ARG GH_VERSION=2.63.2
    RUN set -eux; a="$(dpkg --print-architecture)"; \
        case "$a" in arm64) n=arm64;; amd64) n=x64;; *) echo "unsupported arch $a"; exit 1;; esac; \
        curl -fsSL "https://nodejs.org/dist/v''${NODE_VERSION}/node-v''${NODE_VERSION}-linux-$n.tar.xz" | tar -xJ -C /usr/local --strip-components=1 --exclude='*.md' --exclude=LICENSE; \
        curl -fsSL -o /usr/local/bin/sops "https://github.com/getsops/sops/releases/download/v''${SOPS_VERSION}/sops-v''${SOPS_VERSION}.linux.$a"; chmod +x /usr/local/bin/sops; \
        mkdir -p /opt/gh-extract; curl -fsSL "https://github.com/cli/cli/releases/download/v''${GH_VERSION}/gh_''${GH_VERSION}_linux_$a.tar.gz" | tar -xz -C /opt/gh-extract --strip-components=1; \
        install -m 0755 /opt/gh-extract/bin/gh /usr/local/bin/gh; rm -rf /opt/gh-extract; \
        node --version; sops --version; gh --version >/dev/null; age --version; jq --version; rsync --version >/dev/null; zstd --version
    # Every job leaves its HOME (deploy ssh key, sops age key, vault checkout) and its workspace on the host path the runner shares
    # with the docker daemon. An ephemeral runner exits after one job and the container restarts, so the start script wipes both
    # BEFORE the runner registers again (no glob: find -mindepth 1). Without it each job left ~800 MB on a 96% full disk.
    RUN printf '%s\n' '#!/bin/sh' \
          'for d in "$HOME" "$RUNNER_WORKDIR"; do [ -n "$d" ] && [ -d "$d" ] && find "$d" -mindepth 1 -maxdepth 1 -exec rm -rf {} + ; done' \
          'mkdir -p "$HOME" "$RUNNER_WORKDIR"' \
          'exec /entrypoint.sh "$@"' > /usr/local/bin/ship-runner-start.sh \
        && chmod +x /usr/local/bin/ship-runner-start.sh
  '';
  # docker compose interpolates $VAR / ${VAR} in every value, including dockerfile_inline: every $ is doubled so the shell and
  # ARG references reach the Dockerfile intact.
  shipDockerfile = builtins.replaceStrings [ "$" ] [ "$$" ] shipDockerfileRaw;

  # One ephemeral runner container. HOME and the work dir live under the SAME path on the host and in the container
  # (/tmp/runner/<name>): the deploy job runs `docker run -v $GITHUB_WORKSPACE:... -v $HOME/git/cloud-vault:...` through the host
  # socket, and the daemon resolves those paths on the HOST.
  mkShipRunner = reg: idx:
    let
      name = "${reg.runner_prefix}-${toString idx}";
      root = "${ship.runner_root}/${name}";
    in {
      inherit name;
      value = {
        image = ship.image;
        container_name = name;
        restart = "always";
        network_mode = "host";
        env_file = [ ".secrets" ];
        # wipe HOME + workspace at every (re)start, then the upstream entrypoint; overriding entrypoint resets the image CMD
        entrypoint = [ "/usr/local/bin/ship-runner-start.sh" ];
        command = [ "./bin/Runner.Listener" "run" "--startuptype" "service" ];
        environment = {
          REPO_URL       = reg.repo_url;
          RUNNER_NAME    = name;
          LABELS         = ship.labels;
          RUNNER_WORKDIR = "${root}/work";
          RUNNER_SCOPE   = "repo";
          EPHEMERAL      = if ship.ephemeral then "true" else "false";
          DISABLE_AUTO_UPDATE = "true";
          HOME           = "${root}/home";
        };
        volumes = [
          "/var/run/docker.sock:/var/run/docker.sock"
          "${root}:${root}"
          # the ship engine mounts the sops-decrypted secrets of every service with an env_file; declared here too so the public
          # render in CI (render-dist) and the engine's fresh render are the same (Ship's committed-dist drift guard)
          "./.secrets.d:/run/secrets:ro"
          "./.secrets.json:/run/secrets.json:ro"
        ];
        deploy.resources = {
          limits       = { memory = ship.mem_limit; cpus = ship.cpus; };
          reservations = { memory = "128M"; };
        };
      };
    };

  shipRunners = concatLists (map (reg: genList (i: mkShipRunner reg (i + 1)) reg.replicas) ship.registrations);
  # the image is built by ONE service (the first); the others only reference it
  withBuild = rs:
    if rs == [] then []
    else
      [ (let f = builtins.head rs; in f // { value = f.value // { build = { context = "."; dockerfile_inline = shipDockerfile; }; }; }) ]
      ++ builtins.tail rs;
in
{
  services = listToAttrs ((map mkRunner gha.registrations) ++ (withBuild shipRunners));
}
