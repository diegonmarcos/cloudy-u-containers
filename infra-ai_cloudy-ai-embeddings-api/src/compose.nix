# compose.nix — embeddings-api: Infinity (embeddings + rerank) plus /pdf, one container.
#   - Own code (Type A), packaged by the ship engine (native_build.type=image-wrapper).
#   - Host network, bound to oci-apps' WireGuard address only (mesh direct-dial rule, #1104): the phone and the
#     other VMs dial http://embeddings-api.mesh.diegonmarcos.com:7997, never a public address. Host network is also
#     what gives the container outbound DNS and internet (the weights come from Hugging Face): on this VM a bridge
#     network cannot reach the fleet resolver or the internet (first deploy, 2026-10-25, name resolution failed).
#   - CPU torch; models are downloaded on first start into a named volume and kept across redeploys.
#   - restart unless-stopped so a host reboot brings it back; the memory cap keeps a model spike off
#     the neighbours (about 1.7 GB resident measured, 6G stays the ceiling).
#   - ON DEMAND (#2133): the model container is stopped by default. TWO services here: the always-on front
#     (embeddings-front, same image, `python3 front.py`) owns the mesh address bind:7997 that every consumer dials, and the
#     model container (embeddings-api) listens on loopback only (runtime.on_demand.backend_bind:backend_port). A request that
#     needs the models makes the front start the model container through the Docker socket, wait for /ready and proxy; an
#     idle timer stops it again (the volume stays). Every number comes from build.json runtime.on_demand, nothing here is
#     hardcoded; src/code/test/test_on_demand_guard.py proves the declaration and the wiring.
{ buildJson, container }:

let
  app  = buildJson.containers.app;
  port = toString buildJson.ports.app;
  bind = buildJson.runtime.wg_bind or "10.0.0.6";
  m    = buildJson.models;
  od   = buildJson.runtime.on_demand;
  backendBind = od.backend_bind;
  backendPort = toString od.backend_port;
  binariesImage = "ghcr.io/diegonmarcos/${buildJson.name}-binaries:latest";
in
{
  services = {
    embeddings-api = {
      image          = binariesImage;
      container_name = app.container_name;
      restart        = "unless-stopped";
      network_mode   = "host";
      command        = [ "uvicorn" "main:app" "--host" backendBind "--port" backendPort ];
      env_file       = [];
      environment = {
        EMBED_MODEL  = m.embed;
        RERANK_MODEL = m.rerank;
        EMBED_REVISION  = m.embed_revision;
        RERANK_REVISION = m.rerank_revision;
        BATCH_SIZE   = toString m.batch_size;
        # No analytics from a private fleet service.
        INFINITY_ANONYMOUS_USAGE_STATS = "0";
        HF_HUB_DISABLE_TELEMETRY       = "1";
        OMP_NUM_THREADS                = "4";
      };
      volumes = app.volumes;
      # /health is the gate's liveness (the process listens at once; the models load behind it), so the ship's
      # health wait goes green in seconds; /ready is 200 only once both models are loaded.
      healthcheck = {
        test = [ "CMD" "python3" "-c" "import urllib.request; urllib.request.urlopen('http://${backendBind}:${backendPort}/health', timeout=4)" ];
        interval     = "10s";
        timeout      = "5s";
        # Loading the weights holds the event loop for tens of seconds; 20 misses = 200 s before "unhealthy".
        retries      = 20;
        start_period = "60s";
      };
      deploy.resources =
           (if buildJson.resources ? mem_limit       then { limits       = { memory = buildJson.resources.mem_limit; };       } else {})
        // (if buildJson.resources ? mem_reservation then { reservations = { memory = buildJson.resources.mem_reservation; }; } else {});
    } // (if app ? cloud_run_bridge then { profiles = [ "cloud-run" ]; } else {});

    # The always-on on-demand front: stdlib Python from the same image, bound to the WireGuard address on the service port.
    embeddings-front = {
      image          = binariesImage;
      container_name = od.front_container;
      restart        = "unless-stopped";
      network_mode   = "host";
      command        = [ "python3" "front.py" ];
      env_file       = [];
      environment = {
        BIND_HOST         = bind;
        PORT              = port;
        BACKEND_HOST      = backendBind;
        BACKEND_PORT      = backendPort;
        BACKEND_CONTAINER = od.backend_container;
        IDLE_TIMEOUT_S    = toString od.idle_timeout_s;
        WAKE_TIMEOUT_S    = toString od.wake_timeout_s;
      };
      # The Docker socket lets the front inspect/start/stop the ONE backend container (front.py's DockerSocket builds only those calls).
      volumes = buildJson.containers.front.volumes;
      # /health answers at once with the real state and never wakes the backend, so a stopped model container is a healthy front.
      healthcheck = {
        test = [ "CMD" "python3" "-c" "import urllib.request; urllib.request.urlopen('http://${bind}:${port}/health', timeout=4)" ];
        interval     = "10s";
        timeout      = "5s";
        retries      = 6;
        start_period = "10s";
      };
      oom_score_adj = 0;  # the front is the service's door: it outlives the sacrificial model container
      deploy.resources.limits.memory = od.front_mem_limit;
    };
  };
  volumes = {
    embeddings_api_hf = { name = "embeddings-api_embeddings_api_hf"; }; # #1450: pinned to the existing VM volume
  };
}
