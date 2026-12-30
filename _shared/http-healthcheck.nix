# #2486 the ONE healthcheck for micro hosts: a single bash process over /dev/tcp (no node, python or curl per tick),
# timing from host-classes.json. `timing` is for services that probe with their own binary.
let
  timing = (builtins.fromJSON (builtins.readFile ./host-classes.json)).classes.micro.healthcheck;
in {
  inherit timing;
  # `$$` is compose's escape for a literal `$`.
  http = { ip, port, path }: timing // {
    test = [ "CMD" "bash" "-c" "exec 3<>/dev/tcp/${ip}/${toString port} && printf 'GET ${path} HTTP/1.0\\r\\n\\r\\n' >&3 && read -r -t 4 status <&3 && [[ $$status == *' 200'* ]]" ];
  };
}
