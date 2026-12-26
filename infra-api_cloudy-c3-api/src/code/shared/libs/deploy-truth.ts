// #2459 what "Up to date" is measured against, for Cloud C3 > Stores > Deployed: the registry's digest of each image tag, and for a VM's
// home-manager the revision its last successful Ship deployed against the commits main has made to that VM's paths since. Pure: every
// transport is injected (test-deploy-truth.ts). Nothing is guessed: what a source did not give is null, with the reason in `note`.
import { imageRepoOf } from "./fleet-resources.ts";

export type Fetch = (url: string, init?: { method?: string; headers?: Record<string, string> }) => Promise<{ ok: boolean; status: number; headers: { get(k: string): string | null }; json(): Promise<unknown> }>;

const MANIFESTS = "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json";

export interface Latest { digest: string | null; note: string | null }

/** The digest the registry serves for [ref]'s tag now. Only ghcr.io (the images this fleet builds); a third-party image is pinned by its declaration. */
export async function registryDigest(ref: string, f: Fetch): Promise<Latest> {
  const repo = imageRepoOf(ref);
  if (!repo.startsWith("ghcr.io/") || ref.includes("@")) return { digest: null, note: "not an image this fleet builds (or pinned by digest): compared with the declared image" };
  const name = repo.slice("ghcr.io/".length);
  const tag = ref.slice(repo.length + 1) || "latest";
  try {
    const t = await f(`https://ghcr.io/token?service=ghcr.io&scope=repository:${name}:pull`);
    if (!t.ok) return { digest: null, note: `registry token answered ${t.status}` };
    const token = ((await t.json()) as { token?: string }).token ?? "";
    const m = await f(`https://ghcr.io/v2/${name}/manifests/${tag}`, { method: "HEAD", headers: { authorization: `Bearer ${token}`, accept: MANIFESTS } });
    if (!m.ok) return { digest: null, note: `registry answered ${m.status} for ${name}:${tag}` };
    const d = m.headers.get("docker-content-digest");
    return { digest: d, note: d ? null : "registry gave no digest" };
  } catch (e) {
    return { digest: null, note: `registry not read: ${(e as Error).message}` };
  }
}

export interface HmDeploy {
  flake: string;
  image: string;
  deployed_sha: string | null;
  run_number: number | null;
  run_id: number | null;
  run_at: number | null;
  url: string | null;
  latest_sha: string | null;
  behind_commits: number | null;
  behind_since: number | null;
  note: string | null;
}

const REPO = "/repos/diegonmarcos/cloudy-t-infra";
const epoch = (s: unknown) => (typeof s === "string" ? Math.floor(Date.parse(s) / 1000) || null : null);

/** The paths a VM's home-manager build reads: its own flake and the shared modules (cloud-ship-hm-content-consent.sh vm_paths). */
export const hmPaths = (vm: string) => [`b_infra/nixhm-sudo-${vm}`, "b_infra/_shared"];

/** [vms] (aliases) -> the revision each runs (the "hm-deployed-source <vm> <sha>" notice of its newest successful Ship) and what main changed since. */
export async function hmDeploys(vms: string[], json: (path: string) => Promise<any>, maxRuns = 100): Promise<Record<string, HmDeploy>> {
  const out: Record<string, HmDeploy> = {};
  for (const vm of vms) out[vm] = { flake: `b_infra/nixhm-sudo-${vm}`, image: `ghcr.io/diegonmarcos/nixhm-sudo-${vm}`, deployed_sha: null, run_number: null, run_id: null, run_at: null, url: null, latest_sha: null, behind_commits: null, behind_since: null, note: null };
  const fail = (why: string) => { for (const v of vms) out[v].note ??= why; return out; };
  let runs: any[];
  // status= keeps this one read on GitHub: git-proxy caps a run list at 50, which was hours short of the last Ship of quiet VMs
  try { runs = (await json(`${REPO}/actions/workflows/ship-home-manager.yml/runs?status=completed&per_page=${maxRuns}`)).workflow_runs ?? []; }
  catch (e) { return fail(`ship-home-manager runs not read: ${(e as Error).message}`); }
  const open = new Set(vms);
  // ten job lists at a time (the caller's request waits on this scan), read in run order, newest first
  const done = runs.filter((r) => r.status === "completed");
  let page: any[][] = [];
  for (let n = 0; n < done.length && open.size; n++) {
    const run = done[n];
    if (n % 10 === 0) page = await Promise.all(done.slice(n, n + 10).map((r) => json(`${REPO}/actions/runs/${r.id}/jobs?per_page=100`).then((j) => j.jobs ?? [], () => [])));
    for (const job of page[n % 10]) {
      if (!open.has(job.name)) continue;
      // most runs skip a VM: only a job whose Ship step succeeded can carry the record (no annotation read for the others)
      if (job.steps && !job.steps.some((s: any) => s.name === "Ship" && s.conclusion === "success")) continue;
      let notes: any;
      try { notes = await json(`${REPO}/check-runs/${job.id}/annotations`); }
      catch (e) { out[job.name].note = `deploy record not read: ${(e as Error).message}`; continue; }
      const sha = (Array.isArray(notes) ? notes : []).map((n: any) => new RegExp(`^hm-deployed-source ${job.name} ([0-9a-f]{40})$`).exec(n.message ?? "")?.[1]).find(Boolean);
      if (!sha) continue;
      Object.assign(out[job.name], { deployed_sha: sha, run_number: run.run_number ?? null, run_id: run.id, run_at: epoch(job.completed_at ?? run.updated_at), url: run.html_url ?? null, note: null });
      open.delete(job.name);
    }
  }
  for (const v of open) out[v].note ??= `no successful home-manager Ship of ${v} in the last ${maxRuns} runs`;
  for (const vm of vms) {
    const d = out[vm];
    if (!d.deployed_sha) continue;
    try {
      const base = await json(`${REPO}/commits/${d.deployed_sha}`);
      const since = base?.commit?.committer?.date as string | undefined;
      if (!since) { d.note = "the deployed commit has no date"; continue; }
      const seen = new Map<string, number>();
      for (const path of hmPaths(vm)) {
        const list = await json(`${REPO}/commits?sha=main&per_page=50&path=${path}&since=${since}`);
        for (const c of Array.isArray(list) ? list : []) if (c.sha !== d.deployed_sha) seen.set(c.sha, epoch(c.commit?.committer?.date) ?? 0);
      }
      const newer = [...seen].sort((a, b) => b[1] - a[1]);
      d.behind_commits = newer.length;
      d.latest_sha = newer[0]?.[0] ?? d.deployed_sha;
      d.behind_since = newer.length ? newer[newer.length - 1][1] : null;
    } catch (e) { d.note = `commits since the deploy not read: ${(e as Error).message}`; }
  }
  return out;
}

export interface TfVm { provider: string | null; image: string | null; applied_at: number | null; url: string | null; note: string | null }

export const TF_PROVIDERS = ["oci", "gcloud"];

/** [vms] (aliases) -> the OS image its Terraform instance declares (null = it declares none) and the provider's last apply: the commit of
 *  the state that apply writes. [raw] reads a cloudy-t-infra file of main. */
export async function tfVms(vms: string[], json: (path: string) => Promise<any>, raw: (file: string) => Promise<any>): Promise<Record<string, TfVm>> {
  const out: Record<string, TfVm> = {};
  for (const vm of vms) out[vm] = { provider: null, image: null, applied_at: null, url: null, note: null };
  const failed: string[] = [];
  for (const p of TF_PROVIDERS) {
    let mine: any[];
    try { mine = ((await raw(`c_vps/vps_${p}/src/terraform.json`)).instances ?? []).filter((i: any) => out[i.alias]); }
    catch (e) { failed.push(`${p} declaration not read: ${(e as Error).message}`); continue; }
    for (const i of mine) Object.assign(out[i.alias], { provider: p, image: i.image ?? null });
    if (!mine.length) continue;
    try {
      const last = (await json(`${REPO}/commits?sha=main&per_page=1&path=c_vps/vps_${p}/src/terraform.tfstate.enc`))[0];
      for (const i of mine) Object.assign(out[i.alias], { applied_at: epoch(last?.commit?.committer?.date), url: last?.html_url ?? null });
    } catch (e) { for (const i of mine) out[i.alias].note = `last apply not read: ${(e as Error).message}`; }
  }
  for (const vm of vms) if (!out[vm].provider) out[vm].note ??= failed.join("; ") || "no Terraform instance declares this VM";
  return out;
}
