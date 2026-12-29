{
  description = "Hickory DNS — dist layout v2";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-24.11";

  outputs = { self, nixpkgs }: let
    forAllSystems = nixpkgs.lib.genAttrs [ "x86_64-linux" "aarch64-linux" ];

    buildJson = builtins.fromJSON (builtins.readFile ../build.json);
    container = builtins.fromJSON (builtins.readFile ./build-hickory-dns.json);

    engine = import ../../_shared/engine.nix;
    lib    = nixpkgs.lib;

    caddy_wg_ip = container.services.caddy.ip;
    # IPv6 mirror of caddy_wg_ip (wg0 ULA fd0c:1d00::1). When set, every zone
    # gets apex + wildcard AAAA alongside its A records, so mesh clients prefer
    # IPv6 via Happy Eyeballs and fall back to IPv4 on failure — which is what
    # makes the v4 mesh 10.0.0.0/24 colliding with a hotel/home LAN survivable
    # instead of fatal. Null (field absent) ⇒ v4-only zones, exactly as before.
    caddy_wg_ipv6 = buildJson.dns.caddy_wg_ipv6 or null;
    zones       = buildJson.dns.zones;
    forwarders  = buildJson.dns.forwarders;
    dns_port    = buildJson.ports.dns;
    # Per-zone specific records (e.g. mail/maddy → oci-mail WG IP) emitted
    # before the wildcard so they override the catch-all. Empty default
    # keeps zones with no overrides as pure wildcard.
    records     = buildJson.dns.records or {};
    # #2124: listen addresses are declared apart from the wildcard target (build.json dns.listen_ipv4 /
    # listen_ipv6 = the wg0 hub address 10.0.0.1 / fd0c:1d00::1 on oci-analytics, while the wildcard
    # answers the Caddy host). Absent = the old behaviour: v4 on the Caddy IP, v6 on "::".
    listen_v4   = buildJson.dns.listen_ipv4 or caddy_wg_ip;
    listen_v6   = buildJson.dns.listen_ipv6 or "::";

    # Generated config fragments
    zoneBlocks = lib.concatMapStringsSep "\n\n" (suffix: ''
      [[zones]]
      zone = "${suffix}"
      zone_type = "Primary"
      file = "${suffix}.zone"
    '') zones;

    forwarderBlocks = lib.concatMapStringsSep "\n\n" (ns: ''
      [[zones.stores.name_servers]]
      ip = "${ns}"
      connections = [
        { protocol = { type = "udp" } },
        { protocol = { type = "tcp" } }
      ]
    '') forwarders;

    # #1979 public pages: one forward zone per declared name, so the hub wildcard never answers them.
    publicApex = buildJson.dns.public_apex or { zone = ""; a = ""; };
    publicBlocks = lib.concatMapStringsSep "\n\n" (host: ''
      [[zones]]
      zone = "${host}"
      zone_type = "External"

      [zones.stores]
      type = "forward"

      ${forwarderBlocks}
    '') (buildJson.dns.public_hosts or []);

    namedToml = ''
      listen_addrs_ipv4 = ["${listen_v4}"]
      # wg0 mesh ULA — serve DNS over IPv6 too (fd0c:1d00::1). Default "::" (all v6). On the
      # oci-analytics hub (#2124) unbound-dns64 already owns port 53 on its own v6 addresses, so the
      # declared listen_ipv6 binds exactly the hub ULA; until wg0 carries it the container restarts
      # (restart: unless-stopped) and binds as soon as the address is up.
      listen_addrs_ipv6 = ["${listen_v6}"]
      listen_port = ${toString dns_port}
      directory = "/etc/zones"

      # ── Wildcard zones (catch-all → Caddy WG IP) ──
      ${zoneBlocks}

      # ── Public pages (#1979): forwarded to public DNS, never the hub ──
      ${publicBlocks}

      # ── Root forwarder (everything else → declared upstream DNS) ──
      [[zones]]
      zone = "."
      zone_type = "External"

      [zones.stores]
      type = "forward"

      ${forwarderBlocks}
    '';

    # Build the zone file via explicit string concatenation rather than a
    # Nix `''` multi-line string. The `''` syntax's common-leading-
    # whitespace stripping interacts badly with `${...}` interpolations
    # that emit embedded newlines — leaving stray indent in front of the
    # `$ORIGIN` / `$TTL` directives, which Hickory rejects with
    # `UnexpectedToken(Origin)` (zone directives must start at column 0).
    # Plain "..." + "..." gives us exact control over every byte of
    # output regardless of source indentation.
    mkZoneText = suffix:
      let
        zoneRecords = records.${suffix} or [];
        # #2070: hickory answers an AAAA query for an owned name that has only
        # an A row from the zone wildcard (the hub fd0c:1d00::1), so a v6-first
        # client dials the hub, where nothing listens. A zone file cannot hold
        # an empty AAAA (NODATA), so every owned A-only row that is NOT the hub
        # itself gets an explicit AAAA: the same VM's wg0 ULA (A 10.0.0.N maps
        # to fd0c:1d00::N, the mapping the declared rows already use). The owned
        # name then never inherits the wildcard; a v4-only bind refuses at once
        # on the right host and Happy Eyeballs falls back to the A row.
        hasAAAA = n: lib.any (r: r.name == n && r.type == "AAAA") zoneRecords;
        ulaOf = a:
          let m = builtins.match "10\\.0\\.0\\.([0-9]+)" a; in
          if m == null then throw "hickory #2070: A-only owned row ${a} is not a 10.0.0.N mesh address; declare its AAAA explicitly"
          else "fd0c:1d00::${builtins.head m}";
        # #2124: no exclusion of rows on the Caddy IP. It used to skip rows pointing at the hub itself (their
        # AAAA came from the wildcard); with Caddy moved to oci-apps it silently dropped the explicit AAAA of
        # every owned row on 10.0.0.6 (22 rows, caught by the zone parity check). Every owned A-only row gets
        # its own AAAA, the same ULA the wildcard would give when the row is on the Caddy host.
        aOnly = lib.filter (r: r.type == "A" && !(hasAAAA r.name)) zoneRecords;
        autoAAAA = lib.optionals (caddy_wg_ipv6 != null)
          (map (r: { name = r.name; type = "AAAA"; value = ulaOf r.value; }) aOnly);
        recordBlock = lib.concatMapStrings (r:
          "${r.name}  IN ${r.type}  ${r.value}\n"
        ) (zoneRecords ++ autoAAAA);
      in
        "$ORIGIN ${suffix}.\n"
        + "$TTL 60\n"
        + "@    IN SOA  hickory-dns.${suffix}. admin.${suffix}. 1 3600 900 604800 60\n"
        + "@    IN NS   hickory-dns.${suffix}.\n"
        # #1979 the apex of the public zone answers the public edge (A only: the name exists, so AAAA is empty).
        + (if suffix == publicApex.zone then "@    IN A    ${publicApex.a}\n"
           else "@    IN A    ${caddy_wg_ip}\n"
             + lib.optionalString (caddy_wg_ipv6 != null) "@    IN AAAA ${caddy_wg_ipv6}\n")
        + recordBlock
        + "*    IN A    ${caddy_wg_ip}\n"
        + lib.optionalString (caddy_wg_ipv6 != null) "*    IN AAAA ${caddy_wg_ipv6}\n";

    # Template list: named.toml + one zone file per declared suffix under zones/
    templates =
      [ { name = "named.toml"; text = namedToml; } ]
      ++ (map (s: { name = "zones/${s}.zone"; text = mkZoneText s; }) zones);

  in {
    packages = forAllSystems (system: let
      pkgs = nixpkgs.legacyPackages.${system};
    in {
      default = engine {
        inherit pkgs buildJson container templates;
        srcDir = ./.;
        composeSpec = import ./compose.nix { inherit buildJson container; };
        title = "Hickory DNS";
      };
    });
  };
}
