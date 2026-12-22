// c3ml-upstream.mjs — #2217 slice G5: the C3 ML Routing gateway as this service's OpenRouter upstream, with the way back.
//
// The gateway (c3-ml-routing-api, mesh only) holds the provider key, redacts, enforces the per-service budget and keeps
// the one cost ledger. It is asked FIRST, keyless, as declared service `agents-api`; today's direct call with this
// container's own key follows a transport failure or one of the gateway error types in C3ML_FALL_THROUGH (every gateway
// cap starts at 0 USD, so until the owner sets one the gateway answers over_budget and the call goes direct, exactly as
// before). Any other gateway answer is the answer (blocked_pii is never retried elsewhere). C3ML_GATEWAY_URL empty =
// switched back: the gateway is not asked at all.

export const DEFAULT_FALL_THROUGH = ["switched_off", "over_budget", "lane_busy", "no_key", "auth_unavailable"];

export const fallThroughOf = (env = process.env) =>
  (env.C3ML_FALL_THROUGH ? env.C3ML_FALL_THROUGH.split(",") : DEFAULT_FALL_THROUGH).map((s) => s.trim()).filter(Boolean);

/**
 * POST `body` to the gateway. Resolves { response } when the gateway's answer is the answer, or { fallThrough: reason }
 * when the direct call must be made ("disabled", "network" or the gateway's typed error). A caller abort is rethrown.
 */
export async function viaGateway({ gatewayUrl, service, purpose, path, body, signal, fallThrough = DEFAULT_FALL_THROUGH, fetchImpl = fetch }) {
  if (!gatewayUrl) return { fallThrough: "disabled" };
  let r;
  try {
    r = await fetchImpl(`${gatewayUrl.replace(/\/+$/, "")}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-c3-service": service, "x-c3-purpose": purpose },
      body: JSON.stringify(body),
      signal,
    });
  } catch (e) {
    if (signal?.aborted) throw e;
    return { fallThrough: "network" };
  }
  if (r.ok) return { response: r };
  const text = await r.text().catch(() => "");
  let type = null;
  try { type = JSON.parse(text)?.error?.type || null; } catch { type = null; }
  if (type && fallThrough.includes(type)) return { fallThrough: type };
  return { response: new Response(text, { status: r.status, headers: r.headers }) };
}
