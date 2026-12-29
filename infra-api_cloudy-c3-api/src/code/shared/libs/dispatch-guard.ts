// A dispatch from this API never turns publishing off: a Ship that builds and publishes nothing leaves the release and the
// registry at the old bytes while looking done. Pure (test-dispatch-guard.ts).
export const PUBLISH_INPUTS = ["create_release", "push_oras", "publish", "push"];

/** The publish inputs of [inputs] that are anything but "true"; a dispatch carrying one is refused. */
export function publishingOff(inputs: Record<string, string> | undefined): string[] {
  return PUBLISH_INPUTS.filter((k) => inputs?.[k] !== undefined && String(inputs[k]) !== "true");
}
