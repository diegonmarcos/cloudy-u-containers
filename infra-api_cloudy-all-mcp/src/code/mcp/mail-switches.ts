// mail-switches.ts — the router's own tool mail.intel.switches: the runtime module switches of
// cloud-mail-intel-api (GET / PUT /v1/switches). No SDK import (unit-testable).
//
// Policy: mesh only; the fleet bearer comes from the router's environment and is never an argument or output;
// OFF is always allowed; ON only for a module that costs 0 USD (folders_tier2 is paid; search_semantic only
// while its embedding models are local); nothing but {module, on} is switchable (tier1 mode stays build.json).
// Every change must be mirrored into build.json the same day (mail-switch-drift.ts reports a difference).
import { fail } from "./router.ts";

export const MAIL_INTEL_URL = "http://cloud-mail-intel-api.mesh.diegonmarcos.com:4193";
export const DECLARATION = "cloudy-u-containers user-comm_cloud-mail-intel-api/build.json runtime.mail_intel.switches";

export interface Policy {
  /** every module the service has (crate lib.rs MODULES) */
  modules: string[];
  /** the modules that may be switched ON: 0 USD */
  onAllowed: string[];
  /** ON also needs every embedding model of the module to be local */
  needsLocalEmbedding: string[];
  /** the 0 USD embedding models (crate search.rs LOCAL_MODELS) */
  localModels: string[];
}

export const POLICY: Policy = {
  modules: ["folders_tier1", "folders_tier2", "search_semantic", "search_graph"],
  onAllowed: ["folders_tier1", "search_semantic", "search_graph"],
  needsLocalEmbedding: ["search_semantic"],
  localModels: ["local/e5-small", "local/bge-m3"],
};

export interface SwitchDeps {
  meshDirect: boolean;
  bearer: string | undefined;
  fetch?: typeof fetch;
  policy?: Policy;
  baseUrl?: string;
  /** where the audit line of a switch attempt goes (default: the router's stderr, i.e. its container log) */
  audit?: (line: string) => void;
}

async function getJson(f: typeof fetch, url: string): Promise<any> {
  const r = await f(url, { redirect: "error", signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`GET ${url} -> HTTP ${r.status}`);
  return r.json();
}

export async function readSwitches(f: typeof fetch = fetch, baseUrl = MAIL_INTEL_URL): Promise<Record<string, boolean>> {
  const v = await getJson(f, `${baseUrl}/v1/switches`);
  if (!v || typeof v !== "object" || Array.isArray(v) || !Object.values(v).every((x) => typeof x === "boolean")) {
    throw new Error("GET /v1/switches did not answer {module: bool}");
  }
  return v as Record<string, boolean>;
}

/** Why ON is refused for the module's embedding models, or null. Fails closed on an unknown model. */
async function paidEmbedding(f: typeof fetch, baseUrl: string, module: string, policy: Policy): Promise<string | null> {
  let index: any;
  try {
    index = (await getJson(f, `${baseUrl}/v1/status`))?.modules?.[module]?.index;
  } catch (e) {
    return `its embedding model cannot be read (${e instanceof Error ? e.message : String(e)})`;
  }
  if (typeof index?.active_model !== "string") return "its embedding model cannot be read from /v1/status";
  for (const m of [index.active_model, index.building_model]) {
    if (m === null || m === undefined) continue;
    if (!policy.localModels.includes(m)) return `embedding model '${m}' is paid and the spend is 0 USD`;
  }
  return null;
}

/** Every attempt to change a switch, refused ones included, leaves one line in the router log. Only the validated
 *  module and value are written: never another argument, which could carry a credential. */
export async function mailSwitches(args: Record<string, unknown>, deps: SwitchDeps): Promise<unknown> {
  const result: any = await applySwitch(args, deps);
  if (Object.keys(args).length) {
    const policy = deps.policy ?? POLICY;
    const line = {
      module: policy.modules.includes(args.module as string) ? args.module : null,
      on: typeof args.on === "boolean" ? args.on : null,
      outcome: result?.isError ? "refused_or_failed" : result?.changed ? "changed" : "unchanged",
    };
    const audit = deps.audit ?? ((l: string) => void process.stderr.write(`${l}\n`));
    audit(`[cloudy-all-mcp] audit mail.intel.switches ${JSON.stringify(line)}`);
  }
  return result;
}

async function applySwitch(args: Record<string, unknown>, deps: SwitchDeps): Promise<unknown> {
  const policy = deps.policy ?? POLICY;
  const f = deps.fetch ?? fetch;
  const base = deps.baseUrl ?? MAIL_INTEL_URL;
  if (!deps.meshDirect) return fail("mail.intel.switches is mesh only: call the router on its mesh address, not through the public door");
  const extra = Object.keys(args).filter((k) => k !== "module" && k !== "on");
  if (extra.length) return fail(`refused: only {module, on} are accepted, not ${extra.join(", ")} (tier1 mode and every other setting stay in ${DECLARATION.split(" runtime.")[0]})`);
  const { module, on } = args;
  if (module === undefined && on === undefined) {
    try {
      return { switches: await readSwitches(f, base) };
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  }
  if (typeof module !== "string" || typeof on !== "boolean") return fail("to change a switch pass both module (string) and on (boolean); pass neither to read");
  if (!policy.modules.includes(module)) return fail(`refused: unknown module '${module}' (modules: ${policy.modules.join(", ")})`);
  if (on && !policy.onAllowed.includes(module)) return fail(`refused: ON is only for 0 USD modules (${policy.onAllowed.join(", ")}); ${module} spends money`);

  // OFF is always allowed, so an unreadable current state does not stop it.
  let before: Record<string, boolean> | null = null;
  try {
    before = await readSwitches(f, base);
  } catch (e) {
    if (on) return fail(e instanceof Error ? e.message : String(e));
  }
  if (before && before[module] === on) return { changed: false, module, on, switches: before };
  if (on && policy.needsLocalEmbedding.includes(module)) {
    const why = await paidEmbedding(f, base, module, policy);
    if (why) return fail(`refused: ON for ${module}: ${why}`);
  }
  if (!deps.bearer) return fail("the router has no fleet bearer in its environment (ROUTER_BEARER)");
  let r: Response;
  try {
    r = await f(`${base}/v1/switches`, {
      method: "PUT",
      redirect: "error",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${deps.bearer}` },
      body: JSON.stringify({ [module]: on }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return fail(`PUT /v1/switches did not answer; read the switches again before retrying`);
  }
  if (!r.ok) return fail(`PUT /v1/switches -> HTTP ${r.status}${r.status === 401 ? " (the service's verifier refused the router's bearer)" : ""}`);
  const after: any = await r.json().catch(() => null);
  if (after?.[module] !== on) return fail(`PUT /v1/switches answered without ${module}=${on}`);
  return { changed: true, module, on, switches: after, mirror: `Set ${DECLARATION}.${module} = ${on} today; the drift check reports the difference until then.` };
}
