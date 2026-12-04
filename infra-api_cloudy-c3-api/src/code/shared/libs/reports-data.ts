/**
 * #1978 report routes for the fleet X-ray engines (cloud-xray, infra-obs_reports): the pure parts, free of fastify and fetch
 * imports so the tester (src/test-reports-xray.ts) runs them with plain `node`.
 *
 *  - which report families a client may read through GET /reports/data/:family (cloud-data is PRIVATE: the body is proxied with
 *    the API's token, never fetched by the browser or the APK)
 *  - how POST /reports/run turns an X-ray kind plus its subject into the one `report` input of the reports workflows
 *    (`xray-vm:<id>`, `xray-service:<name>`; the reports entrypoint gates the same subject again before any setup)
 */

/** Families the engines publish under y_old/reports/dist in cloud-data (json + md each). */
export const FIXED_FAMILIES = [
  "cloud_health_daily",
  "cloud_mail_full",
  "cloud_sec_data",
  "cloud_sec_network",
  "cloud_url_health",
  "cloud_health_layers",
  "cloud_xray_full",
] as const;

/** A plain declared name: the same alphabet the app (XrayModel.SUBJECT) and the reports entrypoint accept. */
export const SUBJECT_RE = /^[A-Za-z0-9_.-]{1,64}$/;

/** The per-subject families: one X-ray per VM, per service, per device (X-Ray Device, #1985). */
const SUBJECT_FAMILY_RE = /^cloud_xray_(vm|service|device)_([A-Za-z0-9_.-]{1,64})$/;

/** True when [family] may be read through GET /reports/data/:family (anything else is refused before any request leaves). */
export function dataFamilyOk(family: string): boolean {
  if ((FIXED_FAMILIES as readonly string[]).includes(family)) return true;
  const m = SUBJECT_FAMILY_RE.exec(family);
  return m !== null && !m[2].includes("..");
}

/** The X-ray kinds POST /reports/run accepts besides the plain report kinds; the first needs no subject. */
export const XRAY_KINDS = ["xray-full", "xray-vm", "xray-service"] as const;

/**
 * The workflow `report` input for one run request, or an error text. Plain kinds pass unchanged (a subject is refused for them);
 * xray-vm / xray-service need a plain subject and become `<kind>:<subject>`; xray-full takes none (the app sends `fleet`, accepted).
 */
export function reportInput(kinds: readonly string[], report: string, subject?: string): { input: string } | { error: string } {
  const sub = (subject ?? "").trim();
  if (report === "xray-full") return sub === "" || sub === "fleet" ? { input: "xray-full" } : { error: `xray-full takes no subject (got '${sub}')` };
  if (report === "xray-vm" || report === "xray-service") {
    if (!SUBJECT_RE.test(sub) || sub.includes("..")) return { error: `${report} needs a plain declared name as subject (got '${sub}')` };
    return { input: `${report}:${sub}` };
  }
  if (!kinds.includes(report)) return { error: `unknown report: ${report}` };
  if (sub !== "") return { error: `${report} takes no subject (got '${sub}')` };
  return { input: report };
}

/** The cloud-data path of a family's JSON body (relative to the repository root). */
export function dataPath(base: string, family: string): string {
  return `${base}/${family}.json`;
}
