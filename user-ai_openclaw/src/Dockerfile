# NOT WIRED YET (#2483): the flake and build.json run upstream unchanged. Wiring this publishes a new ghcr package
# (openclaw, openclaw-binaries), which must be public before it is declared.
# OpenClaw, slimmed (#2483): the pinned upstream image with the packages no shipped code can reach removed
# (devDependencies and the dependencies of extensions upstream does not ship) and the docs/qa trees, flattened into
# one layer. Same entrypoint: the ship engine completes the last line with `FROM scratch` + `COPY --from=slim / /`
# + the upstream image's own config, read from the registry.
FROM ghcr.io/openclaw/openclaw:2026.9.9@sha256:7f10d5cc975a90b65192eaa099454fe33ce8ce2390806c61c65cd868e9ef730d AS slim
USER root
COPY openclaw-prune.mjs /tmp/openclaw-prune.mjs
RUN node /tmp/openclaw-prune.mjs /app && rm /tmp/openclaw-prune.mjs && cd /app && node openclaw.mjs --version && node openclaw.mjs plugins list >/dev/null && rm -rf /root/.openclaw /tmp/node-compile-cache
USER node
# @FLATTEN-FINAL-STAGE@
