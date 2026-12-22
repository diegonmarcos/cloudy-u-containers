// Pure (import-free) so node --experimental-strip-types tests can load it.
// #2229 connection reuse. The poller and the probes open several commands to one VM at once (container state plus one curl per
// endpoint); each was a new SSH login, and sshd drops unauthenticated connections past MaxStartups (the VM's own connections,
// posted to the alert channel every 6 h). One master connection per VM carries them all. The short keepalive retires a dead
// master (VM reboot) in about 10 s instead of hanging every later command on it.
export const SSH_MUX_OPTS = [
  "-o", "ControlMaster=auto",
  "-o", "ControlPath=/tmp/c3-ssh-%C",
  "-o", "ControlPersist=600",
  "-o", "ServerAliveInterval=5",
  "-o", "ServerAliveCountMax=2",
];

export const SSH_BASE_OPTS = (connectTimeout: number | string) => [
  ...SSH_MUX_OPTS,
  "-o", "BatchMode=yes",
  "-o", "UserKnownHostsFile=/dev/null",
  // ...which makes every host "new", so accept-new logs a Warning each time.
  // ERROR keeps real failures (auth, timeout) and drops that noise.
  "-o", "LogLevel=ERROR",
  "-o", `ConnectTimeout=${connectTimeout}`,
];

// One argv builder for exec AND the reachability probe, so the two can never
// diverge again (check used ConnectTimeout=5 and a bare `echo ok`, exec used
// 10s + the bash wrap; fleet SSH is mesh-only via the ssh_alias, never the
// public ip).
export function sshArgv(alias: string, wrappedCommand: string, connectTimeout: number | string = 10): string[] {
  return [...SSH_BASE_OPTS(connectTimeout), alias, wrappedCommand];
}

// Address shown for a VM: the mesh address ssh actually uses, not the public ip.
export function vmMeshAddress(vm: { ip: string; wg_ip?: string }): string {
  return vm.wg_ip ?? vm.ip;
}

