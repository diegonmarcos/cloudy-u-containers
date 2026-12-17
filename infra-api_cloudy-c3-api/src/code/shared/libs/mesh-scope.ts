// #2166 Which VMs are WireGuard mesh members. Pure: reads the generated consolidated (native.wireguard.peers, rendered from
// cloudy-t-infra mesh.json). A VM that is not a member (gcp-gpu-embed, vast-ollama) has no mesh IP and is never asked for
// `wg show`; a member declared standby (gcp-proxy) is out of path and is listed in `standby`, not probed; retired inventory
// (vms.<id>.status == "retired") is skipped.
export function meshMemberVms(cfg: unknown): { members: string[]; standby: string[]; skipped: string[] } {
  const c = (cfg ?? {}) as any;
  const peers: any[] = Array.isArray(c?.native?.wireguard?.peers) ? c.native.wireguard.peers : [];
  const byAlias = new Map<string, any>(peers.map((p) => [String(p?.name), p]));
  const members: string[] = [], standby: string[] = [], skipped: string[] = [];
  for (const [vmId, vm] of Object.entries<any>(c?.vms ?? {})) {
    const p = byAlias.get(String(vm?.ssh_alias));
    if (!p || vm?.status === "retired") { skipped.push(vmId); continue; }
    if (p.role === "standby") { standby.push(vmId); continue; }
    members.push(vmId);
  }
  return { members, standby, skipped };
}
