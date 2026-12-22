# my-ai-api — polyglot image (Python Headroom sidecar + Node front).
#
# Sibling of claude-superset-api. Routes to three agent backends (OpenRouter,
# claude-superset-api WG, goose binary) with a plugin pipeline:
#   RTK     — ANSI stripping + tool-result truncation (Node, RTK_ENABLED=1)
#   Caveman — assistant filler-phrase stripping (Python sidecar, CAVEMAN_ENABLED=1)
#   Ponytail— per-request savings profile (X-Ponytail-Mode: off|lite|full|ultra)
#   Headroom— token compression via vendored Rust core (Python sidecar)
#
# Build context (assembled by engine.nix from flake nativeBuild.extraFiles):
#   ./vendor/headroom/   vendored Apache-2.0 Headroom source (maturin/pyo3 + Python)
#   ./py/                compress_service.py (FastAPI sidecar)
#   ./server.mjs         Node front (OpenAI/Ollama/Anthropic → multi-backend)
#   ./package.json
#   ./start.sh           process supervisor
#
# Built on the arm64 cloud-builder-x (oci-apps) — no QEMU. Stage 1 compiles the
# Headroom Rust core via maturin into a wheel; stage 2 is a slim Python+Node
# runtime. Adapted from claude-superset-api's multi-stage Dockerfile (rustls,
# no openssl).

ARG PYTHON_VERSION=3.13

# ─── Stage 1: build the Headroom wheel (Rust core via maturin) ───────────────
FROM python:${PYTHON_VERSION}-slim AS builder

RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential g++ curl ca-certificates patchelf git \
    && rm -rf /var/lib/apt/lists/*

RUN python -m pip install --no-cache-dir uv

# Rust toolchain (pinned to match vendor/headroom/rust-toolchain.toml = 1.95.0).
ENV CARGO_HOME=/usr/local/cargo \
    RUSTUP_HOME=/usr/local/rustup \
    PATH=/usr/local/cargo/bin:${PATH}
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
      | sh -s -- -y --no-modify-path --profile minimal --default-toolchain 1.95.0

WORKDIR /build
# Vendored Headroom source (pyproject.toml + Cargo workspace + crates + python).
COPY vendor/headroom/ /build/

# Build + install the wheel with the proxy (FastAPI/uvicorn — used by the sidecar)
# and code (AST CodeCompressor) extras. ML extras are intentionally omitted on arm64.
RUN uv pip install --system ".[proxy,code]"

# Fail-loud smoke check: the Rust core must import before we ship.
RUN cd /tmp && python -c "from headroom._core import SmartCrusher; from headroom import compress; print('headroom core OK')"

# ─── Stage 2: runtime (Python + Node) ────────────────────────────────────────
FROM python:${PYTHON_VERSION}-slim AS runtime

ARG NODE_MAJOR=22
ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    HOME=/home/appuser \
    RTK_ENABLED=1 \
    CAVEMAN_ENABLED=1 \
    PONYTAIL_DEFAULT_MODE=full \
    AGENTS_PRINCIPLES_ENABLED=1 \
    CLOUD_PRINCIPLES_ENABLED=1

# Node (for server.mjs) + curl (start.sh readiness probe) + git.
#
# git is NOT incidental here. This image mounts the shared checkout and runs
# goose from inside it (see start.sh), which only makes sense if the agent can
# commit and push what it changes. The runtime stage had no git at all — only
# the discarded builder stage did — so goose could open every file in six
# repositories and not run a single git command: `git: not found`. That reads
# as "the agent chose not to commit" rather than "the agent cannot", which is
# why it went unnoticed while the tree looked correctly mounted.
# The claude CLI in the RUN below is NOT a line of this file: @AGENT_TOOLBELT_NPM@
# is substituted by _shared/engine.nix from the ONE fleet declaration in
# _shared/agent-toolbelt.json (npm_globals). It used to be typed out here, which
# installed whatever version that build fetched and then froze it in a cached
# layer — the CLI aged out and started refusing model ids the fleet declares.
# Also install goose (Block) — the container ships a preconfigured agent so it
# is self-contained: `docker exec -it my-ai-api goose session` works out of the
# box, pointed at OpenRouter via the container's OPENROUTER_API_KEY (sops-decrypted
# at ship time). goose is downloaded as a static binary for the target arch.
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates git \
    && curl -fsSL https://deb.nodesource.com/setup_${NODE_MAJOR}.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && ARCH="$(uname -m)" \
    && case "$ARCH" in \
         aarch64|arm64) GOOSE_ARCH="aarch64-unknown-linux-gnu" ;; \
         x86_64|amd64)  GOOSE_ARCH="x86_64-unknown-linux-gnu"  ;; \
         *) echo "unsupported arch: $ARCH" >&2; exit 1 ;; \
       esac \
    && GOOSE_VER="1.44.0" \
    && curl -fsSL "https://github.com/block/goose/releases/download/v${GOOSE_VER}/goose-${GOOSE_ARCH}.tar.gz" \
       | tar -xz -C /usr/local/bin ./goose \
    && chmod +x /usr/local/bin/goose \
    && goose --version \
    && @AGENT_TOOLBELT_NPM@ \
    && rm -rf /var/lib/apt/lists/*

# Agent toolbelt (#366, extended to full coverage by #509). Same reasoning as
# git above: the agent that runs in this image is expected to search a
# six-repository checkout, edit it, commit, push, and then prove its own CI
# went green — which needs a process/network/editor toolbelt, not just
# gh/yq/ripgrep. The package list and the gh/yq install are NOT hand-typed
# here: both placeholders are substituted by _shared/engine.nix from the
# single fleet-wide declaration in _shared/agent-toolbelt.json (the same one
# hermes-agent and my-ai_claude-api consume), so this Dockerfile cannot drift
# from theirs. Edit that JSON, never this line.
RUN apt-get update \
    && apt-get install -y --no-install-recommends @AGENT_TOOLBELT_APT@ \
    && rm -rf /var/lib/apt/lists/*
RUN @AGENT_TOOLBELT_EXTRA_RUN@

# Python runtime: the installed site-packages (headroom + _core.so + deps) and
# the `headroom` console script, copied from the builder.
# NOTE: CPython's lib dir is major.minor (python3.13) regardless of the patch
# release — and the cloud-builder injects PYTHON_VERSION as the full patch
# (e.g. 3.13.14), so ${PYTHON_VERSION} must NOT be used in this path. Pin
# major.minor to match the `python:3.13-slim` base tag above.
COPY --from=builder /usr/local/lib/python3.13/site-packages /usr/local/lib/python3.13/site-packages
COPY --from=builder /usr/local/bin/headroom /usr/local/bin/headroom

# App code.
WORKDIR /app
COPY server.mjs mcp.mjs sessions-store.mjs http-post.mjs c3ml-upstream.mjs package.json /app/
COPY gateway.mjs /app/gateway.mjs
COPY bots.json /app/bots.json
COPY bots/ /app/bots/
COPY py/ /app/py/
COPY start.sh /app/start.sh
COPY principles/ /app/principles/
# #764 shared Jev gate (goose PreToolUse plugin; installed into ~/.agents/plugins by start.sh).
COPY jev-gate/ /app/jev-gate/
RUN chmod +x /app/start.sh

# Non-root appuser; HOME holds the persisted session store + ~/.headroom ledger
# (mounted as the my_ai_home named volume at runtime).
# The goose config lives under /app/.config (XDG_CONFIG_HOME), NOT under
# /home/appuser — the my_ai_home:/home/appuser volume would otherwise shadow it
# and pin whatever config landed on first boot, so config edits would never
# propagate on redeploy. Keeping it in the image layer at /app makes goose read
# the freshly-built config every deploy while sessions/headroom persist in the volume.
RUN useradd -r -m -u 10001 appuser \
    && mkdir -p /home/appuser/.headroom \
    && mkdir -p /app/.config/goose \
    && chown -R appuser:appuser /home/appuser /app
COPY configs/goose-config.yaml /app/.config/goose/config.yaml
RUN chown appuser:appuser /app/.config/goose/config.yaml

ENV HOME=/home/appuser \
    XDG_CONFIG_HOME=/app/.config

USER appuser

EXPOSE 3217 12436 8890
CMD ["/app/start.sh"]
