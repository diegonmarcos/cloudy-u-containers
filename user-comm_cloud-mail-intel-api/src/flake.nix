{
  description = "cloud-mail-intel-api — Cloud Mail Intelligence service (#2214), dist layout v2 (Type A, own code)";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-24.11";

  outputs = { self, nixpkgs }: let
    forAllSystems = nixpkgs.lib.genAttrs [ "x86_64-linux" "aarch64-linux" ];

    buildJson = builtins.fromJSON (builtins.readFile ../build.json);
    # No derived build-<svc>.json on the first render (the am-api / c3-ml-routing-api pattern): compose.nix
    # falls back to the oci-apps wg0 address and engine.nix to `container.container.image or null`.
    container = {};

    engine = import ../../_shared/engine.nix;
    nb = buildJson.docker.native_build;

  in {
    packages = forAllSystems (system: let
      pkgs = nixpkgs.legacyPackages.${system};
    in {
      default = engine {
        inherit pkgs buildJson container;
        srcDir = ./.;
        templates = [];
        # The declared folder tree, compiled by _shared/lib/derive-mail-rules.ts from the mail rules data
        # and committed like the rest; mounted read-only and served as GET /v1/taxonomy.
        extraAssets = [
          { name = "taxonomy.json"; src = ./taxonomy.json; }
        ];
        composeSpec = import ./compose.nix { inherit buildJson container; };
        nativeBuild = {
          cmd       = nb.cmd;
          binary    = nb.binary;
          baseImage = nb.base_image;
          apt       = nb.apt or "";
        };
        title = "cloud-mail-intel-api (Cloud Mail Intelligence, v2)";
      };
    });
  };
}
