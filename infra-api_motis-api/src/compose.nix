# compose.nix — motis-api (#2107): the fleet's own MOTIS 2 (https://github.com/motis-project/motis, MIT), official image pinned by
# digest, timetable only (no OSM street data: the Mobility cards need stoptimes, not routing), fed ONLY by the open-licence GTFS /
# GTFS-RT feeds declared in build.json runtime.gtfs_feeds.
#   - motis-import (one-shot): downloads each feed into the data volume (a failed download keeps the last good file), writes the MOTIS
#     config (JSON is YAML) from build.json, and runs `motis import`; it runs on every ship, so a ship refreshes the static timetable.
#   - motis-api: `motis server` on the imported data, host network bound to oci-apps' WireGuard address only (mesh direct-dial rule,
#     #1104): mesh http://motis-api.mesh.diegonmarcos.com:8093 (owned Hickory row), public c3-pvt.diegonmarcos.com/motis-api behind
#     the shared gate (fleet bearer), which the hub Caddy reaches on 10.0.0.6:8093. Host network also gives the import and the
#     GTFS-RT polling outbound internet (a bridge network on this VM cannot reach the fleet resolver).
# Held out of Ship (build.ship_hold) until oci-apps keeps 15 GB free (#1994).
{ buildJson, container }:

let
  app   = buildJson.containers.app;
  rt    = buildJson.runtime;
  port  = toString buildJson.ports.app;
  bind  = rt.wg_bind;
  feeds = rt.gtfs_feeds;

  # one JSON fragment per declared feed; the import keeps only those whose calendar has not ended (feed-live.sh)
  dataset = f: "${builtins.toJSON f.tag}:${builtins.toJSON ({ path = "${f.tag}.gtfs.zip"; } // (if (f.rt or [ ]) != [ ] then { rt = map (u: { url = u; }) f.rt; } else { }))}";

  serverConfig = builtins.toJSON {
    host = bind;
    port = buildJson.ports.app;
    n_threads = rt.threads;
    data_attribution_link = rt.attribution;
  };
  timetableConfig = builtins.toJSON {
    first_day = "TODAY";
    num_days = rt.num_days;
    railviz = false;
    with_shapes = false;
    update_interval = rt.rt_update_s;
  };
  # without the closing brace: the live datasets are appended at run time
  timetableOpen = builtins.substring 0 (builtins.stringLength timetableConfig - 1) timetableConfig;

  select = builtins.concatStringsSep "\n" (map (f:
    "if feed_live ${f.tag}.gtfs.zip \"$today\"; then ds=\"$ds\${ds:+,}\"'${dataset f}'; else echo 'feed ${f.tag} skipped: its calendar has ended'; fi"
  ) feeds);

  fetch = builtins.concatStringsSep "\n" (map (f:
    "wget -q -T 120 -O ${f.tag}.gtfs.zip.part '${f.url}' && mv ${f.tag}.gtfs.zip.part ${f.tag}.gtfs.zip || { rm -f ${f.tag}.gtfs.zip.part; [ -s ${f.tag}.gtfs.zip ] || { echo 'no copy of feed ${f.tag}'; exit 1; }; }"
  ) feeds);

  # MOTIS refuses a timetable with no dataset, so with no live feed the config carries no timetable at all.
  # compose interpolates "$", so every one the shell must see is doubled.
  importScript = builtins.replaceStrings [ "$" ] [ "$$" ] (''
    set -e
    mkdir -p /data/in /data/data
    cd /data/in
    ${fetch}
    '' + builtins.readFile ./feed-live.sh + ''
    today=$(date -u +%Y%m%d)
    ds=""
    ${select}
    tt=""
    open='' + "'" + timetableOpen + "'" + ''

    if [ -n "$ds" ]; then tt=",\"timetable\":$open,\"datasets\":{$ds}}"; fi
    printf '{"server":%s%s}\n' '${serverConfig}' "$tt" > config.yml
    exec /motis import -c config.yml -d /data/data
  '');

  resources =
       (if app.resources ? mem_limit       then { limits       = { memory = app.resources.mem_limit; };       } else { })
    // (if app.resources ? mem_reservation then { reservations = { memory = app.resources.mem_reservation; }; } else { });

  logging = { driver = "json-file"; options = { max-size = "1m"; max-file = "3"; }; };
in
{
  services = {
    motis-import = {
      image          = app.image;
      container_name = "${app.container_name}-import";
      restart        = "no";
      network_mode   = "host";
      entrypoint     = [ "/bin/sh" "-c" ];
      command        = [ importScript ];
      volumes        = app.volumes;
      deploy.resources = resources;
      inherit logging;
    };
    motis-api = {
      image          = app.image;
      container_name = app.container_name;
      restart        = "unless-stopped";
      network_mode   = "host";
      command        = [ "/motis" "server" "-d" "/data/data" ];
      volumes        = app.volumes;
      depends_on     = { motis-import = { condition = "service_completed_successfully"; }; };
      healthcheck = {
        test         = [ "CMD" "wget" "-q" "-O" "/dev/null" "http://${bind}:${port}/api/v1/health" ];
        interval     = "30s";
        timeout      = "5s";
        retries      = 5;
        start_period = "60s";
      };
      deploy.resources = resources;
      inherit logging;
    };
  };
  volumes = {
    motis_data = { };
  };
}
