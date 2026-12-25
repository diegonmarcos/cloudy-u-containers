FROM alpine:3.19
USER root

RUN apk add --no-cache \
    bash \
    openssh-client \
    curl \
    openssl \
    bind-tools \
    git \
    jq \
    docker-cli \
    tzdata

# Static dagu binary from GitHub releases — avoids dynamic-link issues from
# copying out of the hardened official image (which strips apk and may link
# against a different musl version).
RUN ARCH=$(uname -m) && \
    case "$ARCH" in x86_64) DA="amd64";; aarch64) DA="arm64";; esac && \
    curl -sfL "https://github.com/dagucloud/dagu/releases/download/v2.31.1/dagu_2.31.1_linux_${DA}.tar.gz" \
      -o /tmp/dagu.tar.gz && \
    tar -xzf /tmp/dagu.tar.gz -C /usr/local/bin/ dagu && \
    rm /tmp/dagu.tar.gz && \
    chmod +x /usr/local/bin/dagu

# Install websocat (WebSocket CLI — ntfy bridge)
RUN ARCH=$(uname -m) && \
    case "$ARCH" in x86_64) WS_ARCH="x86_64-unknown-linux-musl";; aarch64) WS_ARCH="aarch64-unknown-linux-musl";; esac && \
    curl -sfL "https://github.com/vi/websocat/releases/download/v1.14.0/websocat_max.${WS_ARCH}" -o /usr/local/bin/websocat && \
    chmod +x /usr/local/bin/websocat

# Install yq (YAML processor)
RUN ARCH=$(uname -m) && \
    case "$ARCH" in x86_64) YQ_ARCH="amd64";; aarch64) YQ_ARCH="arm64";; esac && \
    curl -sfL "https://github.com/mikefarah/yq/releases/download/v4.45.1/yq_linux_${YQ_ARCH}" -o /usr/local/bin/yq && \
    chmod +x /usr/local/bin/yq

# ssh connection sharing for every DAG step. ops_git-sync alone dials oci-apps about 50 times per run and several DAGs
# start on the same minute, so sshd (MaxStartups 3:50:10) dropped connections and posted "beginning MaxStartups
# throttling" to health_resources. One authenticated connection per user@host now carries the sessions. Command-line
# options still win; alpine's ssh_config includes this directory. Guard: dags/test_ssh-mux-and-df-bounds.py.
RUN mkdir -p /etc/ssh/ssh_config.d && printf '%s\n' \
    'Host *' \
    '  ControlMaster auto' \
    '  ControlPath /tmp/ssh-mux-%C' \
    '  ControlPersist 120' \
    '  ServerAliveInterval 15' \
    '  ServerAliveCountMax 3' \
    > /etc/ssh/ssh_config.d/10-mux.conf

# Create dagu user (UID 1000 — compose mounts /home/dagu/.ssh)
RUN addgroup -g 1000 dagu && adduser -D -u 1000 -G dagu -h /home/dagu dagu

# Bake ONLY the static files. dags/, base.yaml and fetch-token.sh arrive via
# compose bind-mounts (see compose.nix volumes).
COPY triggers.json /etc/dagu/triggers.json
COPY ntfy-bridge.sh /usr/local/bin/ntfy-bridge.sh
RUN chmod +x /usr/local/bin/ntfy-bridge.sh

# Ensure dagu user can access SSH keys mounted from host
RUN mkdir -p /home/dagu/.ssh && chown -R dagu:dagu /home/dagu/.ssh

EXPOSE 8080
ENTRYPOINT ["dagu"]

LABEL org.opencontainers.image.source="https://github.com/diegonmarcos/cloud-infra"
