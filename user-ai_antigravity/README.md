# user-ai_antigravity

Google Antigravity (`agy`) as a browser terminal: ttyd behind oauth2-proxy (Google provider, one allowed email).

- Runs on oci-apps (#2128), host network, oauth2-proxy on the mesh address `10.0.0.6:8450`, ttyd on loopback `127.0.0.1:7690`. Declared in `build.json` (ports, 2G memory limit, sacrificial `oom_score_adj` 600, vault secrets), rendered by the Ship like every service (`src/compose.nix`, `src/flake.nix`, own multi-arch `src/Dockerfile`).
- Secrets: `OAUTH_CLIENT_ID`, `OAUTH_CLIENT_SECRET`, `COOKIE_SECRET`, `ALLOWED_EMAIL` live in the private vault (`Linux-Containers/user-ai_antigravity/src/secrets*.yaml`) and reach the container as the `.secrets` env_file. No value lives in this repo.
- Persistence: named volume `antigravity_persist` on `/persist`. The Cloud Run copy sat on a GCS bucket in the suspended GCP project and is not reachable; the volume starts empty.
- Sign-in: the Google OAuth client belongs to the suspended GCP project and carries the old Cloud Run callback as its authorised redirect URI; add the new host's `/oauth2/callback` to it (and set `REDIRECT_URL`) before sign-in can succeed.
- Cloud Run (retired/standby): the declaration stays in cloudy-t-infra `c_vps/vps_gcloud/src/terraform.json` -> `cloud_run_services[name=agy]`; its amd64 image still builds in `.github/workflows/cloud-run-images.yml` (the Dockerfile is multi-arch).
