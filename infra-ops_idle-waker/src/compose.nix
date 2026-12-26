# #2460 the idle waker: host network (it redirects and dials the host's ports), NET_ADMIN for the nat
# rules and the socket mark, the Docker socket to start and stop, /opt/containers read-only for
# `compose up` after an idle_pull service's containers were removed. restart=unless-stopped like the
# embeddings front: without it a managed service that is stopped cannot be reached.
{ buildJson, container }:

let
  app = buildJson.containers.app;
  w = buildJson.waker;
  classes = (builtins.fromJSON (builtins.readFile ../../_shared/run-classes.json)).services;
  target = t: t // {
    inherit (classes.${t.name}) run_class idle_after_min;
    dir = "/opt/containers/${t.project}";
  };
  config = {
    inherit (w) control_port mesh4 mesh6 ntfy hold_s wake_timeout_s;
    state_file = "/state/stopped.json";
    targets = map target w.targets;
  };
in
{
  services = {
    idle-waker = {
      image = "ghcr.io/diegonmarcos/${buildJson.name}-binaries:latest";
      container_name = app.container_name;
      network_mode = "host";
      restart = "unless-stopped";
      cap_add = [ "NET_ADMIN" ];
      command = [ "python3" "-u" "/app/waker.py" ];
      environment = {
        TZ = buildJson.timezone;
        WAKER_CONFIG = builtins.toJSON config;
      };
      volumes = [
        "/var/run/docker.sock:/var/run/docker.sock"
        "/opt/containers:/opt/containers:ro"
        "idle-waker-state:/state"
      ];
      healthcheck = {
        test = [ "CMD" "python3" "-c" "import urllib.request; urllib.request.urlopen('http://127.0.0.1:${toString w.control_port}/status', timeout=20)" ];
        interval = "60s";
        timeout = "30s";
        retries = 3;
        start_period = "20s";
      };
      deploy.resources = {
        limits = { memory = buildJson.resources.mem_limit; };
        reservations = { memory = buildJson.resources.mem_reservation; };
      };
    };
  };

  volumes = {
    idle-waker-state = { name = "idle-waker-state"; };
  };
}
