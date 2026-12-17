#!/usr/bin/env bash
# #2166 GENERATED-DATA SYNC: _shared/mesh-peers.mirror.json is a byte-equal copy of cloudy-t-infra dist/mesh-peers.json
# (schema wg-mesh-peers/v2, stamped with the sha of mesh.json, the one WireGuard membership declaration). The guards in this repo
# read the peers from it; nothing here declares a peer. Usage: bash _shared/sync-mesh-peers.sh [path-to-cloudy-t-infra]
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
T="${1:-${CLOUD_T_INFRA:-$HOME/git/cloud-t-infra}}"
[ -f "$T/1_cloud-configs/dist/mesh-peers.json" ] || { echo "no cloudy-t-infra checkout with dist/mesh-peers.json at $T"; exit 1; }
cp "$T/1_cloud-configs/dist/mesh-peers.json" "$HERE/mesh-peers.mirror.json"
echo "synced mesh-peers.mirror.json from $T"
