# compose.nix — docker-compose spec for dagu (DAG-based workflow scheduler).
# engine.nix serialises this attrset via lib.generators.toYAML and merges
# compose-defaults.json into every service. Paths are relative to dist/
# (docker-compose project-directory at deploy time).
{ buildJson, container, svc }:

let
  app = buildJson.containers.app;
  # Own-code: pull the engine-built+pushed image (real Dockerfile, native arch
  # per deploy host) — matches every other own-code service (dbgate/kg-store/…).
  # NO compose-side `build:` — that re-used a stale amd64 dagu:latest and never
  # rebuilt on the aarch64 host. The engine builds ghcr.io/…/dagu-binaries:latest.
  image = "ghcr.io/diegonmarcos/${buildJson.name}-binaries:latest";
  # #2222 the container variables a DAG step may read. A scheduled run does NOT inherit the container environment, and a DAG env
  # entry `X: ''${X}` is resolved at load time without it, so the step got the literal text (mail reconcile: HTTP 401 on every run
  # while a manual `dagu start` passed). Steps read these with `$(printenv X)`. test_dag-secret-text.py guards this list.
  stepEnv = [
    "AM_LIFECYCLE_TOKEN"
    "AUTHELIA_BEARER_TOKEN"
    "AUTHELIA_OIDC_CLIENT_ID"
    "AUTHELIA_OIDC_CLIENT_SECRET"
    "AUTHELIA_TOKEN_URL"
    "GITEA_TOKEN"
    "GITHUB_TOKEN"
    "HTTP_TO_SMTP_PROXY_API_KEY"
    "MADDY_NOREPLY_PASSWORD" # #2258 lib/mail-failure.sh smtp login: it must pass through like a step var
    "NOREPLY_PASSWORD"
    "BACKUP_S3_ACCESS_KEY"
    "BACKUP_S3_SECRET_KEY"
    "RUSTIC_PASSWORD"
    "STALWART_LOGIN_PASSWORD"
    "UMAMI_PASSWORD"
    "UMAMI_USERNAME"
  ];
in
{
  services = {
    dagu = {
      image = image;
      container_name = app.container_name;
      network_mode = "host";
      # reaps the ssh ControlPersist masters (re-parented to PID 1 when their step ends); dagu does not reap orphans
      init = true;
      # #2381 runs an earlier container left "running" are recorded as interrupted before the server reads them
      entrypoint = [ "sh" "-c" "sh /var/lib/dagu/dags/lib/deploy-hold.sh sweep; exec dagu start-all" ];
      env_file = [ ".secrets" ];
      environment = [
        "DAGU_HOST=${svc.dagu.ip}"
        # #2259 Dagu 2.22+ refuses (HTTP 400) a request whose Host it does not know while auth.mode is none. These are the
        # names the edge and the mesh use; IP literals and single-label names are always accepted.
        "DAGU_ALLOWED_HOSTS=${buildJson.domain},.mesh.diegonmarcos.com"
        "DAGU_DAGS_DIR=/var/lib/dagu/dags"
        "DAGU_BASE_CONFIG=/var/lib/dagu/base.yaml"
        # #2197 #2201: run history and step logs on the dagu_data volume. The default (~/.local/share/dagu) is inside the
        # container, so every redeploy dropped them. Guard: dags/test_dag-persistence.py.
        "DAGU_DAG_RUNS_DIR=/var/lib/dagu/data/dag-runs"
        "DAGU_LOG_DIR=/var/lib/dagu/data/logs"
        "DAGU_ENV_PASSTHROUGH=${builtins.concatStringsSep "," stepEnv}"
        # SSO (#1147): dagu has no "oidc" auth mode; OIDC is part of mode "builtin" (docs.dagu.sh,
        # server-admin/authentication/oidc). Mode stays "none" until the sso-oidc-issue bundle delivers
        # DAGU_AUTH_MODE=builtin together with DAGU_OIDC_CLIENT_SECRET and the break-glass admin
        # (DAGU_AUTH_BUILTIN_INITIAL_ADMIN_USERNAME / _PASSWORD). The edge gate (2FA) stays in front.
        "DAGU_AUTH_MODE=\${DAGU_AUTH_MODE:-none}"
        "DAGU_AUTH_OIDC_ISSUER=https://sso.diegonmarcos.com"
        "DAGU_AUTH_OIDC_CLIENT_ID=dagu-ui"
        "DAGU_AUTH_OIDC_CLIENT_SECRET=\${DAGU_OIDC_CLIENT_SECRET:-}"
        "DAGU_AUTH_OIDC_CLIENT_URL=https://workflows.diegonmarcos.com"
        "DAGU_AUTH_OIDC_SCOPES=openid,profile,email"
        "DAGU_AUTH_OIDC_WHITELIST=me@diegonmarcos.com"
        "DAGU_AUTH_OIDC_AUTO_SIGNUP=true"
        "DAGU_AUTH_OIDC_DEFAULT_ROLE=admin"
        "DAGU_TZ=Europe/Berlin"
        "DAGU_NAVBAR_COLOR=#1a1a2e"
        "DAGU_NAVBAR_TITLE=C3 Workflows"
        "AUTHELIA_OIDC_CLIENT_ID=dagu-cc"
        "AUTHELIA_OIDC_CLIENT_SECRET=\${AUTHELIA_OIDC_DAGU_SECRET}"
        "AUTHELIA_TOKEN_URL=https://auth.diegonmarcos.com/api/oidc/token"
        "DAGU_PORT=${toString buildJson.ports.app}"
      ];
      volumes = [
        "dagu_data:/var/lib/dagu/data"
        "octocode_repos:/var/lib/dagu/data/repos"
        "./assets/dags:/var/lib/dagu/dags"
        "./configs/base.yaml:/var/lib/dagu/base.yaml:ro"
        "./configs/fetch-token.sh:/var/lib/dagu/fetch-token.sh:ro"
        "/opt/ssh-keys/dagu:/home/dagu/.ssh:ro"
        "/var/run/docker.sock:/var/run/docker.sock"
      ];
      deploy.resources = {
        limits       = { memory = "256m"; cpus = "1.0"; };
        reservations = { memory = "64M"; };
      };
    };
  };
  volumes = {
    dagu_data = {};
    octocode_repos = { name = "octocode_repos"; };
  };
}
