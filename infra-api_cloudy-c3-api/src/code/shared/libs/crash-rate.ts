/**
 * Crash reports of ONE build in the window (#2184). Two upload artefacts used to read as a storm:
 *  - the event's `ts` is the UPLOAD time: an app that flushes its backlog posts old crashes within seconds
 *    (cloud-store 2026-12-18 12:59:45-48Z: 8 events, 7 old builds). The crash's own time wins when the
 *    event carries one (meta.time_ms, meta.time, meta.crash_time_ms); otherwise the upload time is used;
 *  - crashes of different builds are different problems: the count is the WORST SINGLE BUILD
 *    (meta.version, else meta.build, else meta.sha), so a flush of 8 crashes from 7 old builds is 2 at most,
 *    while 5 fresh crashes of the current build still reach crash_rate_down.
 * Exported for the tests.
 */
export function crashCountFromLines(lines: string[], windowH: number, nowMs: number): number {
  const since = nowMs - windowH * 3_600_000;
  const perBuild = new Map<string, number>();
  for (const line of lines) {
    if (!line.includes('"crash"')) continue;
    try {
      const e = JSON.parse(line);
      if (e.kind !== "crash") continue;
      const m = (e.meta && typeof e.meta === "object") ? e.meta as Record<string, unknown> : {};
      const own = Number(m.time_ms ?? m.crash_time_ms) || Date.parse(String(m.time ?? ""));
      const at = Number.isFinite(own) && own > 0 ? own : Date.parse(e.ts);
      if (!(at >= since)) continue;
      const build = String(m.version ?? m.build ?? m.sha ?? "?");
      perBuild.set(build, (perBuild.get(build) ?? 0) + 1);
    } catch { /* a cut first line */ }
  }
  return Math.max(0, ...perBuild.values());
}

