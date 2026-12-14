#!/usr/bin/env bash
# #1875: live parity of the cloudy-c3-api shadow hook against the real c3-execd sidecar (see test-execd-live-parity.ts).
# Needs sshd (installed on the CI runner), go and node; starts a throwaway sshd and c3-execd on loopback and stops both.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
execd_src="$here/../../infra-ops_c3-execd/src/code"
T="$(mktemp -d)"
pids=()
cleanup() { for p in "${pids[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done; rm -rf "$T"; }
trap cleanup EXIT

SSHD="$(command -v sshd || true)"; [ -n "$SSHD" ] || SSHD=/usr/sbin/sshd
if [ ! -x "$SSHD" ]; then sudo apt-get install -y -qq openssh-server >/dev/null; SSHD=/usr/sbin/sshd; fi

port() { python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])'; }
SSH_PORT="$(port)"; EXECD_PORT="$(port)"
mkdir -p "$T/.ssh"; chmod 700 "$T" "$T/.ssh"
ssh-keygen -q -t ed25519 -N '' -f "$T/id_ed25519"
ssh-keygen -q -t ed25519 -N '' -f "$T/host_ed25519"
cp "$T/id_ed25519.pub" "$T/authorized_keys"; chmod 600 "$T/authorized_keys"
cat >"$T/sshd_config" <<CFG
Port $SSH_PORT
ListenAddress 127.0.0.1
HostKey $T/host_ed25519
PidFile $T/sshd.pid
AuthorizedKeysFile $T/authorized_keys
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
UsePAM no
StrictModes no
LogLevel ERROR
CFG
cat >"$T/.ssh/config" <<CFG
Host testvm
  HostName 127.0.0.1
  Port $SSH_PORT
  User $(id -un)
  IdentityFile $T/id_ed25519
  StrictHostKeyChecking no
  UserKnownHostsFile /dev/null
CFG
# ssh reads its config from the passwd home, not $HOME: a shim puts the throwaway config in front of the real client
REAL_SSH="$(command -v ssh)"
mkdir -p "$T/bin"
printf '#!/bin/sh\nexec "%s" -F "%s/.ssh/config" "$@"\n' "$REAL_SSH" "$T" >"$T/bin/ssh"
chmod +x "$T/bin/ssh"
"$SSHD" -f "$T/sshd_config" -D -e 2>"$T/sshd.log" & pids+=($!)

(cd "$execd_src" && CGO_ENABLED=0 go build -o "$T/c3-execd" ./cmd/c3-execd)
TOKEN="$(python3 -c 'import secrets;print(secrets.token_hex(32))')"
HOME="$T" SSH_CONFIG="$T/.ssh/config" EXECD_TOKEN="$TOKEN" EXECD_LISTEN="127.0.0.1:$EXECD_PORT" "$T/c3-execd" 2>"$T/execd.log" & pids+=($!)

for _ in $(seq 1 50); do
  (exec 3<>"/dev/tcp/127.0.0.1/$EXECD_PORT") 2>/dev/null && (exec 3<>"/dev/tcp/127.0.0.1/$SSH_PORT") 2>/dev/null && break
  sleep 0.2
done
if ! PATH="$T/bin:$PATH" ssh -o BatchMode=yes testvm 'echo ok' >/dev/null 2>"$T/ssh.err"; then echo "throwaway sshd unusable:"; cat "$T/ssh.err" "$T/sshd.log"; exit 1; fi
cd "$here"
PATH="$T/bin:$PATH" HOME="$T" C3_EXECD_URL="http://127.0.0.1:$EXECD_PORT" C3_EXECD_TOKEN="$TOKEN" node test-execd-live-parity.ts || { echo "--- c3-execd log"; cat "$T/execd.log"; exit 1; }
