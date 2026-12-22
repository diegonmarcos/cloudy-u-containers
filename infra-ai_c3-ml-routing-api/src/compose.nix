# compose.nix — c3-ml-routing-api (#2217), the fleet's one AI gateway.
# engine.nix serialises this via lib.generators.toYAML, merging compose-defaults.json (bounded logs, restart no).
#
# WG-ONLY (the finterm-api / jev-sidecar pattern): host network, the listener bound to the oci-apps WireGuard IP
# (10.0.0.6), reachable from the mesh and, from slice G5, from cloudy-ai-api's /ai/ml row; never a public NIC.
#
# The declaration reaches the binary as data, rendered here, never baked into the image:
#   C3ML_CONFIG       = build.json runtime.gateway (services, lanes, budgets at 0 USD, switches, aliases, limits)
#   C3ML_REDACT_JSON  = _shared/jev-gate/jev-gate.json `redact` (the fleet's secret patterns, read at render, not copied)
# Secrets (.secrets env_file from the vault's sops file): C3ML_KEK seals the key the owner enters on the phone;
# C3ML_OPENROUTER_API_KEY is the optional bootstrap. Neither is ever logged.
# Volumes: c3-ml-data (ledger, sealed keys, overrides, classifiers), c3-ml-models (model files, slice G4).
{ buildJson, container }:

let
  app = buildJson.containers.app;
  svc = container.services or {};
  wgIp = (svc."c3-ml-routing-api" or {}).ip or "10.0.0.6";
  port = toString buildJson.ports.app;
  binary = baseNameOf buildJson.docker.native_build.binary;
  jevGate = builtins.fromJSON (builtins.readFile ../../_shared/jev-gate/jev-gate.json);
  binariesImage = "ghcr.io/diegonmarcos/${buildJson.name}-binaries:latest";
  res = buildJson.resources;
in
{
  services = {
    c3-ml-routing-api = {
      image = binariesImage;
      container_name = app.container_name;
      network_mode = "host";
      env_file = [ ".secrets" ];
      environment = {
        PORT             = port;
        BIND_HOST        = wgIp;
        C3ML_DATA        = "/data";
        C3ML_MODELS      = "/models";
        C3ML_CONFIG      = builtins.toJSON buildJson.runtime.gateway;
        C3ML_REDACT_JSON = builtins.toJSON jevGate.redact;
        RUST_LOG         = "info";
      };
      volumes = [ "c3_ml_data:/data" "c3_ml_models:/models" ];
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
    c3_ml_data   = { name = "c3-ml-data"; };
    c3_ml_models = { name = "c3-ml-models"; };
  };
}
