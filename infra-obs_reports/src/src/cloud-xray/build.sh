#!/bin/sh
# cloud-xray (#1978): X-ray C3 full + per VM + per service + the fleet layer report, c3-report/v1.
# XRAY_KIND=full|vm|service and XRAY_SUBJECT=<vm id|service name> choose the run (default full, as a derive of `all`).
set -eu
ROOT="$(cd "$(dirname "$0")" && pwd)"
BINARY="cloud-xray"
. "$ROOT/../_crate_engine.sh"
engine_dispatch "$@"
