FROM rust:1.88-slim-bookworm AS builder
RUN apt-get update && apt-get install -y --no-install-recommends \
    pkg-config libssl-dev ca-certificates git \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /build
# All Rust sources live under src/ (workspace root).
COPY src/ /build/
RUN cargo build --release
# The layer-deadline tests are the ONLY executable proof that a wedged probe
# cannot hang the report again: nothing else in this repo runs `cargo test`, so
# without this line health_full2::with_deadline is unverified code that happens
# to compile. Scoped by name (not the whole workspace) so this gate stays about
# the hang and cannot be turned red by an unrelated test elsewhere.
# --nocapture so the loud ::error:: timeout line is visible in the build log.
# --release reuses the artefacts the line above just built.
RUN cargo test --release --bin cloud-health-full-daily health_full2::tests -- --nocapture
# fleet::tests decide which VMs the reach guard counts (#391: VmState,
# RunningUnverified, is_reachable). 6768921d added them and said they would
# "run for the first time in CI" — but the line above is scoped to
# health_full2, so the image build compiled them and executed none ("11
# filtered out", run 36016356510). Same name-scoping, same reason.
# #2067 the second command: the mail report probes what the declarations name (one layer, hadolint DL3059)
RUN cargo test --release -p reports-common fleet::tests -- --nocapture && \
    cargo test --release --bin cloud-mail-health-full decl::tests -- --nocapture && \
    cargo test --release --bin cloud-health-full-daily held::tests -- --nocapture && \
    cargo test --release --bin cloud-sec-data repo_scan::tests -- --nocapture

FROM debian:bookworm-slim
# git: #2244 the repo secret scan (cloud-sec-data) walks checkouts with it; without it the scan covered nothing.
# WireGuard stack: wireguard-tools provides wg/wg-quick; iproute2 provides ip
# (wg-quick shells out to it); iptables is required by wg-quick when
# AllowedIPs routes are split. jq is used by entrypoint.sh to derive
# ~/.ssh/config from cloud-data JSON.
# resolvconf is intentionally NOT installed — its postinst tries to symlink
# /etc/resolv.conf which is in-use during Docker buildkit and the install
# fails. Our AllowedIPs (10.0.0.0/24) does not push DNS, so wg-quick runs
# fine without it.
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates openssh-client curl dnsutils iputils-ping netcat-openbsd \
    openssl yara rsync jq git \
    graphviz plantuml \
    wireguard-tools iproute2 iptables \
    && rm -rf /var/lib/apt/lists/*

# Install D2 (architecture diagrams) — binary release
RUN ARCH=$(dpkg --print-architecture) && \
    curl -sfL "https://github.com/terrastruct/d2/releases/latest/download/d2-linux-${ARCH}.tar.gz" | \
    tar xz -C /usr/local/bin --strip-components=1 --wildcards '*/d2' || true

# Install sops — entrypoint.sh decrypts NOREPLY_PASSWORD (outbound SMTP-AUTH
# for the daily-mail send) from 2_secrets/src/builds/aa-sui_tools-maddy-secrets.yaml.
# Version pinned to the same v3.9.4 used by 1_cicd/src/scripts/cloud-ship-terraform-deploy-apply.sh,
# 1_cicd/src/cicd/lint-secrets-coverage.yml and 9_others/src/ensure-deps.sh.
RUN ARCH=$(dpkg --print-architecture) && \
    curl -fsSL -o /usr/local/bin/sops \
      "https://github.com/getsops/sops/releases/download/v3.9.4/sops-v3.9.4.linux.${ARCH}" && \
    chmod 0755 /usr/local/bin/sops && sops --version

# Install Pikchr (inline SVG diagrams) — fossil tarball → make
# Source of truth: reports/build-deps.json (URL + version hash + sha256 of every file that is compiled).
# The files are pinned, not the tarball: pikchr.org serialises the same check-in differently over time.
# Only the verified files are copied into the build directory.
COPY build-deps.json /tmp/build-deps.json
COPY fetch-tarball.sh /tmp/fetch-tarball.sh
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev make jq && \
    URL=$(jq -r .pikchr.url /tmp/build-deps.json) && \
    MIRROR=$(jq -r '.pikchr.mirror_url // empty' /tmp/build-deps.json) && \
    DEST=$(jq -r .pikchr.install_path /tmp/build-deps.json) && \
    sh /tmp/fetch-tarball.sh /tmp/pikchr.tar.gz "$MIRROR" "$URL" && \
    mkdir -p /tmp/pikchr-src /tmp/pikchr-build && tar xzf /tmp/pikchr.tar.gz -C /tmp/pikchr-src --strip-components=1 && \
    jq -r '.pikchr.files | to_entries[] | "\(.value)  \(.key)"' /tmp/build-deps.json | (cd /tmp/pikchr-src && sha256sum -c --strict -) && \
    jq -r '.pikchr.files | keys[] | "/tmp/pikchr-src/" + .' /tmp/build-deps.json > /tmp/pikchr.files && \
    xargs -a /tmp/pikchr.files cp -t /tmp/pikchr-build && \
    make -C /tmp/pikchr-build pikchr && \
    install -m 0755 /tmp/pikchr-build/pikchr "$DEST" && \
    rm -rf /tmp/pikchr-src /tmp/pikchr-build /tmp/pikchr.files /tmp/pikchr.tar.gz /tmp/build-deps.json /tmp/fetch-tarball.sh && \
    apt-get purge -y gcc libc6-dev make && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*
    # NOTE: jq is intentionally NOT purged here — entrypoint.sh needs it at
    # runtime to derive ~/.ssh/config from cloud-data JSON. Earlier builds
    # purged jq alongside the pikchr build deps, leaving the final image
    # without jq even though stage-1 had installed it.

# Fetch community YARA rules at build time
RUN mkdir -p /usr/local/share/yara-rules/community && \
    curl -sL https://urlhaus.abuse.ch/downloads/urlhaus.rules \
      -o /usr/local/share/yara-rules/community/urlhaus.yar || true

# Copy binaries (names match Cargo workspace members in src/Cargo.toml)
# Master: cloud-health-full-daily
# Derives: cloud-mail-health-full, cloud-url-health-report,
#          cloud-sec-network-report, cloud-sec-data-report
COPY --from=builder /build/target/release/cloud-health-full-daily /usr/local/bin/
COPY --from=builder /build/target/release/cloud-mail-health-full /usr/local/bin/
COPY --from=builder /build/target/release/cloud-url-health-report /usr/local/bin/
COPY --from=builder /build/target/release/cloud-sec-network /usr/local/bin/
COPY --from=builder /build/target/release/cloud-sec-data /usr/local/bin/
# #1978 X-ray engines (XRAY_KIND=full|vm|service)
COPY --from=builder /build/target/release/cloud-xray /usr/local/bin/

# Bundle YARA rules (custom + infra)
COPY src/cloud-sec-data-report/yara-rules/ /usr/local/share/yara-rules/

# Entrypoint — same pattern as cloud-builder-x
COPY entrypoint.sh /opt/reports/entrypoint.sh
RUN chmod +x /opt/reports/entrypoint.sh

LABEL org.opencontainers.image.source="https://github.com/diegonmarcos/cloud-infra"
LABEL org.opencontainers.image.description="cloud-data-reports — health report runner (SSH, WG, SOPS setup). Source moved cloud-data/y_old/reports -> cloud-infra/a_solutions/infra-obs_reports 2026-08-19; report OUTPUT still publishes to cloud-data."

WORKDIR /root/git/cloud-infra/a_solutions/infra-obs_reports/src
ENTRYPOINT ["/opt/reports/entrypoint.sh"]
CMD ["all"]
