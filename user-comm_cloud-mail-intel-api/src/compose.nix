# compose.nix — cloud-mail-intel-api (#2214), the Cloud Mail Intelligence service.
# engine.nix serialises this via lib.generators.toYAML, merging compose-defaults.json (bounded logs, restart no).
#
# WG-ONLY (the finterm-api / c3-ml-routing-api pattern): host network, the listener bound to the oci-apps
# WireGuard IP (10.0.0.6), reachable from the mesh only; never a public NIC.
#
# Declared data reaches the binary as environment, rendered here from build.json runtime.mail_intel:
#   MAIL_INTEL_SWITCHES  the module switch defaults (build.json runtime.mail_intel.switches; search_graph ON since M3)
#   JMAP_URL, VERIFY_URL, POLL_INTERVAL, QUEUE_MAX, GATEWAY_URL (#2214 M4: the C3 ML Routing gateway on wg0)
#   OWN_DOMAINS (#2214 M7: the graph's awaiting_me / awaiting_them)
#   TIER1_MODE, TIER1_TARGET_PRECISION (#2214 M4b: build.json runtime.mail_intel.tier1; shadow | apply),
#   TIER1_MIN_HOLDOUT, TIER1_DAILY_WRITE_CAP (#2214: the stricter apply gate)
# The JMAP credential: JMAP_USER is declared (build.json runtime.mail_intel.jmap_user); JMAP_PASSWORD is the
# sorter's ME_PASSWORD, imported per key into .secrets by the Ship step (build.json secrets_from).
# Volumes: cloud-mail-intel-data (one SQLite file per module, switches.json); the taxonomy asset read-only.
{ buildJson, container }:

let
  app = buildJson.containers.app;
  svc = container.services or {};
  wgIp = (svc."cloud-mail-intel-api" or {}).ip or "10.0.0.6";
  port = toString buildJson.ports.app;
  binary = baseNameOf buildJson.docker.native_build.binary;
  binariesImage = "ghcr.io/diegonmarcos/${buildJson.name}-binaries:latest";
  res = buildJson.resources;
  mi = buildJson.runtime.mail_intel;
in
{
  services = {
    cloud-mail-intel-api = {
      image = binariesImage;
      container_name = app.container_name;
      network_mode = "host";
      # .secrets: JMAP_PASSWORD only, imported per key from the Stalwart secrets (build.json secrets_from).
      env_file = [ ".secrets" ];
      environment = {
        PORT                = port;
        BIND_HOST           = wgIp;
        MAIL_INTEL_DATA     = "/data";
        TAXONOMY_PATH       = "/assets/taxonomy.json";
        MAIL_INTEL_SWITCHES = builtins.toJSON mi.switches;
        JMAP_URL            = mi.jmap_url;
        JMAP_USER           = mi.jmap_user;
        VERIFY_URL          = mi.verify_url;
        POLL_INTERVAL       = toString mi.poll_interval_s;
        QUEUE_MAX           = toString mi.queue_max;
        GATEWAY_URL         = mi.gateway_url;
        TIER1_MODE          = mi.tier1.mode;
        TIER1_TARGET_PRECISION = mi.tier1.target_precision;
        TIER1_MIN_HOLDOUT   = toString mi.tier1.min_holdout;
        TIER1_DAILY_WRITE_CAP = toString mi.tier1.daily_write_cap;
        TIER1_OOD           = mi.tier1.ood;
        TIER1_LABEL_DAILY_WRITE_CAP = toString mi.tier1.label_daily_write_cap;
        TIER1_MIN_UNFILED_N = toString mi.tier1.min_unfiled_n;
        TIER1_COLLAPSE_MIN_DOMAINS = toString mi.tier1.collapse_min_domains;
        TIER1_COLLAPSE_MAX_SD = toString mi.tier1.collapse_max_sd;
        OWN_DOMAINS         = mi.own_domains;
        GRAPH_NO_PERSON_MERGE = builtins.concatStringsSep "," mi.graph.no_person_merge;
        RUST_LOG            = "info";
      };
      volumes = [
        "cloud_mail_intel_data:/data"
        "./assets/taxonomy.json:/assets/taxonomy.json:ro"
      ];
      healthcheck = {
        test = [ "CMD" "/usr/local/bin/${binary}" "--healthcheck" "http://${wgIp}:${port}/health" ];
        interval     = "30s";
        timeout      = "10s";
        retries      = 3;
        start_period = "15s";
      };
      deploy.resources = {
        limits       = { memory = res.mem_limit; cpus = res.cpus; };
        reservations = { memory = res.mem_reservation; };
      };
    };
  };
  volumes = {
    cloud_mail_intel_data = { name = "cloud-mail-intel-data"; };
  };
}
