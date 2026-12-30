import type { AppModule } from "../../lib-mcp/src/registry.js";

/**
 * C3-Watchdog.
 *
 * #2495 the C3-Watchdog app is retired: its pages are Cloud C3 > AGI > Self Healing > Watchdog, so this
 * module drives Cloud C3's package. The id stays, so callers keep working.
 *
 * No routes beyond the contract yet — this app serves what libs:devtools
 * AppDebugServer gives every member and nothing more. When its Kotlin calls
 * AppDebugServer.route("<group>", ...), list the ops here in the same change:
 * the phone is the truth, and a catalog that lags it is worse than an empty
 * one because it is believed.
 */
const mod: AppModule = {
  id: "c3-watchdog",
  pkg: "com.diegonmarcos.cloudc3",
  label: "C3-Watchdog",
  routes: [],
};

export default mod;
