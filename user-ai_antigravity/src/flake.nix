{
  description = "antigravity: Google Antigravity (agy) browser terminal (ttyd behind oauth2-proxy) — dist layout v2 (Type A, own Dockerfile)";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-24.11";

  outputs = { self, nixpkgs }: let
    forAllSystems = nixpkgs.lib.genAttrs [ "x86_64-linux" "aarch64-linux" ];

    # ── Data sources (declarative JSON) ────────────────────────────
    buildJson = builtins.fromJSON (builtins.readFile ../build.json);
    container = builtins.fromJSON (builtins.readFile ./build-antigravity.json);

    engine = import ../../_shared/engine.nix;

  in {
    packages = forAllSystems (system: let
      pkgs = nixpkgs.legacyPackages.${system};
    in {
      default = engine {
        inherit pkgs buildJson container;
        srcDir = ./.;
        templates = [];
        composeSpec = import ./compose.nix { inherit buildJson container; };
        # The service-shipped Dockerfile plus the files it COPYs land together in code/<arch>/.
        nativeBuild = {
          dockerfile = ./Dockerfile;
          extraFiles = [ ./entrypoint.sh ./toolbar_inject.html ./seed_git ];
        };
        title = "Antigravity (agy) web terminal";
      };
    });
  };
}
