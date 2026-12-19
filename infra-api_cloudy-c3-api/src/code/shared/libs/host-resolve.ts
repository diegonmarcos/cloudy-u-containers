// #2201 one host, every spelling: the declared VM id (oci-E2-f_0), its declared ssh alias (oci-mail) or the mesh peer name. Pure (no import), so
// test-host-factory.ts drives it on fixtures. config.ts#resolveVmId (throws) and #tryResolveVmId (null) are built on it.

/** The declared VM id for a name or alias, or null. An alias wins over an id only when it maps to a declared VM. */
export function resolveHostName(name: string, vmIds: string[], aliasToVm: Record<string, string>): string | null {
  if (Object.prototype.hasOwnProperty.call(aliasToVm, name) && vmIds.includes(aliasToVm[name])) return aliasToVm[name];
  return vmIds.includes(name) ? name : null;
}

/** Every key a per-host table may hold this host under: the spelling asked for, the declared id and its alias, in that order, no duplicates. */
export function hostKeys(name: string, vmIds: string[], aliasToVm: Record<string, string>, vmToAlias: Record<string, string>): string[] {
  const id = resolveHostName(name, vmIds, aliasToVm);
  const out = [name];
  if (id) { out.push(id); if (vmToAlias[id]) out.push(vmToAlias[id]); }
  return [...new Set(out)];
}
