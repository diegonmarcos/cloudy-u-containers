# ╔══════════════════════════════════════════════════════════════════╗
# ║  VENDORED — copy of upstream Mattermost server/build/Dockerfile  ║
# ║                                                                  ║
# ║  Upstream : github.com/mattermost/mattermost                     ║
# ║  Branch   : release-11.7                                         ║
# ║  Commit   : 7560789b94b67924944200d985bb6ddc27f815e5             ║
# ║  Path     : server/build/Dockerfile                              ║
# ║  Fetched  : 2026-06-05                                           ║
# ║                                                                  ║
# ║  Why vendored: produces an arm64 image of upstream Mattermost    ║
# ║  TE 11.7.x (which upstream does not publish to Docker Hub for    ║
# ║  arm64). Built locally via `--build-arg MM_PACKAGE=…arm64.tar.gz`║
# ║  on the oci-apps cloud-builder. Bit-identical to amd64 image     ║
# ║  upstream publishes, just from the arm64 binary tarball.         ║
# ║                                                                  ║
# ║  Drift policy: keep verbatim. Bump UPSTREAM.txt + this file      ║
# ║  together when bumping branches. Audit diff against upstream     ║
# ║  before merging the bump.                                        ║
# ╚══════════════════════════════════════════════════════════════════╝

# First stage - Ubuntu with document processing dependencies and curl for downloading
# ── LOCAL ADDITION (#2339): the Cloud Chat UI plugin (cloud-chat-ui/, built here, no webapp patch) ───────────
FROM golang:1.25-bookworm AS c3-server
COPY cloud-chat-ui /p
RUN /p/build.sh server

FROM node:22-bookworm-slim AS c3-webapp
COPY cloud-chat-ui /p
RUN /p/build.sh webapp

FROM c3-server AS c3-pack
COPY --from=c3-webapp /p/webapp/dist /p/webapp/dist
RUN /p/build.sh pack
# ── end LOCAL ADDITION ──────────────────────────────────────────────────────────────────────────────────────

FROM ubuntu:noble-20251013@sha256:c35e29c9450151419d9448b0fd75374fec4fff364a27f176fb458d472dfc9e54 AS builder
# Setting bash as our shell, and enabling pipefail option
SHELL ["/bin/bash", "-o", "pipefail", "-c"]

# Build Arguments
ARG PUID=2000
ARG PGID=2000
# MM_PACKAGE build arguments controls which version of mattermost to install, defaults to latest stable enterprise
# e.g. https://releases.mattermost.com/9.7.1/mattermost-9.7.1-linux-amd64.tar.gz
ARG MM_PACKAGE="https://latest.mattermost.com/mattermost-enterprise-linux"

# Install needed packages and indirect dependencies.
# LOCAL ADDITIONS: jq + xz-utils for the prepackaged-plugin loader below
# (jq parses plugins.json, xz extracts the static ffmpeg tarball).
RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get install --no-install-recommends -y \
  ca-certificates \
  curl \
  media-types \
  mailcap \
  unrtf \
  wv \
  poppler-utils \
  tidy \
  tzdata \
  jq \
  xz-utils \
  && rm -rf /var/lib/apt/lists/*

# Set mattermost group/user and download Mattermost
RUN mkdir -p /mattermost/data /mattermost/plugins /mattermost/client/plugins \
  && groupadd --gid ${PGID} mattermost \
  && useradd --uid ${PUID} --gid ${PGID} --comment "" --home-dir /mattermost mattermost \
  && curl -L $MM_PACKAGE | tar -xvz \
  && chown -R mattermost:mattermost /mattermost /mattermost/data /mattermost/plugins /mattermost/client/plugins

# LOCAL ADDITION (#2457): dark login and signup pages
COPY cloud-chat-ui/login-dark.sh cloud-chat-ui/login-dark.css /tmp/c3-login/
RUN sh /tmp/c3-login/login-dark.sh /mattermost/client && rm -rf /tmp/c3-login

# Create PostgreSQL client SSL directory structure for ssl_mode=require
RUN mkdir -p /mattermost/.postgresql \
  && chmod 700 /mattermost/.postgresql

# ╔══════════════════════════════════════════════════════════════════╗
# ║ LOCAL ADDITION (not in upstream Dockerfile) — Prepackaged plugins ║
# ║                                                                  ║
# ║ Bake plugins as PREPACKAGED PLUGINS. Mattermost's startup scans   ║
# ║ /mattermost/prepackaged_plugins/ for *.tar.gz bundles and auto-   ║
# ║ installs them on first boot (app/plugin.go: "Processing           ║
# ║ prepackaged plugin"). Both bundle AND signature file MUST be      ║
# ║ present — the file-existence check is hardcoded, separate from    ║
# ║ verification.                                                     ║
# ║                                                                  ║
# ║ Why NOT extract into /mattermost/plugins/ directly: the plugin    ║
# ║ "sync from file store" runs first; when env var                  ║
# ║ MM_PLUGINSETTINGS_PLUGINSTATES_<id>_ENABLE=true marks the plugin ║
# ║ as "managed" but the file store is empty, the server REMOVES     ║
# ║ the locally-extracted plugin before activating it                ║
# ║ ("Removing local installation of managed plugin before sync",    ║
# ║ app/plugin.go:288). The prepackaged path bypasses that sync.     ║
# ║                                                                  ║
# ║ Signature verification: MM_PLUGINSETTINGS_REQUIREPLUGINSIGNATURE  ║
# ║ must be false at runtime (set in compose.nix); we ship upstream   ║
# ║ tarballs verbatim and have no access to Mattermost's signing key. ║
# ║                                                                  ║
# ║ Data-driven: plugin URLs + sigs live in plugins.json (FIRE RULE   ║
# ║ 4). Adding a plugin = edit plugins.json + rebuild image. No       ║
# ║ Dockerfile change needed.                                         ║
# ╚══════════════════════════════════════════════════════════════════╝
COPY plugins.json /tmp/plugins.json
RUN mkdir -p /mattermost/prepackaged_plugins \
  && jq -r '.plugins[] | "\(.name) \(.url) \(.sig)"' /tmp/plugins.json \
     | while read -r name url sig; do \
         echo "[plugins] downloading $name -> /mattermost/prepackaged_plugins/$name.tar.gz" ; \
         curl -fSL "$url" -o "/mattermost/prepackaged_plugins/$name.tar.gz" ; \
         curl -fSL "$sig" -o "/mattermost/prepackaged_plugins/$name.tar.gz.sig" ; \
       done \
  && rm /tmp/plugins.json \
  && chown -R mattermost:mattermost /mattermost/prepackaged_plugins

# ╔══════════════════════════════════════════════════════════════════╗
# ║ LOCAL ADDITION — ffmpeg static binary (arm64)                     ║
# ║                                                                  ║
# ║ The Agents plugin's meeting-transcription feature requires        ║
# ║ ffmpeg on PATH (logs "ffmpeg not installed, transcriptions will   ║
# ║ be disabled" on startup without it). The final stage is           ║
# ║ distroless so apt-installed ffmpeg can't be COPYd cleanly — too   ║
# ║ many shared library deps. Solution: download BtbN's static arm64  ║
# ║ build (single binary, no shared deps) in the builder stage and    ║
# ║ COPY it into the distroless final stage below.                    ║
# ║                                                                  ║
# ║ Pinned to `latest` tag (BtbN updates rolling). For stricter       ║
# ║ pinning, replace with a dated tag from BtbN/FFmpeg-Builds.        ║
# ╚══════════════════════════════════════════════════════════════════╝
RUN curl -fSL https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linuxarm64-gpl.tar.xz \
       -o /tmp/ffmpeg.tar.xz \
  && tar -xJf /tmp/ffmpeg.tar.xz -C /tmp \
  && mv /tmp/ffmpeg-master-latest-linuxarm64-gpl/bin/ffmpeg /usr/local/bin/ffmpeg \
  && mv /tmp/ffmpeg-master-latest-linuxarm64-gpl/bin/ffprobe /usr/local/bin/ffprobe \
  && chmod +x /usr/local/bin/ffmpeg /usr/local/bin/ffprobe \
  && rm -rf /tmp/ffmpeg.tar.xz /tmp/ffmpeg-master-latest-linuxarm64-gpl

# Final stage using distroless for minimal attack surface
# ── LOCAL ADDITION (#2339): the plugin bundle and the entrypoint that puts it in the file store at start ─────
COPY --from=c3-pack --chown=2000:2000 /p/out/cloud-chat-ui.tar.gz /mattermost/c3/cloud-chat-ui.tar.gz
COPY --from=c3-pack --chown=2000:2000 /p/server/dist-seed/seed /mattermost/c3/seed
# ── end LOCAL ADDITION ──────────────────────────────────────────────────────────────────────────────────────

FROM gcr.io/distroless/base-debian12

# Some ENV variables
ENV PATH="/mattermost/bin:${PATH}"
ENV MM_SERVICESETTINGS_ENABLELOCALMODE="true"
ENV MM_INSTALL_TYPE="docker"

# Copy over metadata files needed by runtime
COPY --from=builder /etc/mime.types /etc

# Copy CA certificates for SSL/TLS validation with proper ownership
COPY --from=builder --chown=2000:2000 /etc/ssl/certs /etc/ssl/certs

# Copy document processing utilities and necessary support files
COPY --from=builder /usr/bin/pdftotext /usr/bin/pdftotext
COPY --from=builder /usr/bin/wvText /usr/bin/wvText
COPY --from=builder /usr/bin/wvWare /usr/bin/wvWare
COPY --from=builder /usr/bin/unrtf /usr/bin/unrtf
COPY --from=builder /usr/bin/tidy /usr/bin/tidy
COPY --from=builder /usr/share/wv /usr/share/wv

# LOCAL ADDITION — ffmpeg static binary for Agents plugin transcription.
# Statically linked, no shared library deps to copy.
COPY --from=builder /usr/local/bin/ffmpeg /usr/local/bin/ffmpeg
COPY --from=builder /usr/local/bin/ffprobe /usr/local/bin/ffprobe

# Copy necessary libraries for document processing utilities
COPY --from=builder /usr/lib/libpoppler.so* /usr/lib/
COPY --from=builder /usr/lib/libfreetype.so* /usr/lib/
COPY --from=builder /usr/lib/libpng.so* /usr/lib/
COPY --from=builder /usr/lib/libwv.so* /usr/lib/
COPY --from=builder /usr/lib/libtidy.so* /usr/lib/
COPY --from=builder /usr/lib/libfontconfig.so* /usr/lib/

# Copy mattermost from builder stage
COPY --from=builder --chown=2000:2000 /mattermost /mattermost

# Copy passwd including mattermost user
COPY  passwd /etc/passwd

# We should refrain from running as privileged user
USER mattermost

# Healthcheck to make sure container is ready - using mmctl instead of curl for distroless compatibility
HEALTHCHECK --interval=30s --timeout=10s \
  CMD ["/mattermost/bin/mmctl", "system", "status", "--local"]

# Configure entrypoint and command with proper permissions
WORKDIR /mattermost
# LOCAL ADDITION (#2339)
ENTRYPOINT ["/mattermost/c3/seed"]
CMD ["/mattermost/bin/mattermost"]

EXPOSE 8065 8067 8074 8075

# Declare volumes for mount point directories.
# LOCAL DIVERGENCE from upstream: /mattermost/plugins + /mattermost/client/plugins
# REMOVED from this list. Upstream ships the binary with ZERO plugins and expects
# the operator to install at runtime via System Console (which writes into the
# named volume). We bake the Agents plugin into the image and want the running
# container to SEE the baked content. With newer Docker + buildkit, VOLUME-declared
# paths do NOT reliably auto-populate from the image's directory content when the
# container starts — auto-populate was deprecated for buildkit-built images and
# stopped firing for both named AND anonymous volumes (verified empirically on
# oci-apps 2026-06-05 — empty 4KB anon volume mounted on top of image's 60+MB
# plugin tree). Without the VOLUME directive, docker mounts nothing at this path
# and the image's /mattermost/plugins/mattermost-ai/ stays visible to the runtime.
# Plugin updates ship via image rebuild (build.json#docker.build_args.MM_PLUGIN_*_URL).
VOLUME ["/mattermost/data", "/mattermost/logs", "/mattermost/config"]
