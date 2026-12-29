// legs.ts (#2427): try an entry's urls in order. A read may fall back to the next url after any failure. Anything else
// (write, admin, unknown access) falls back only while nothing was sent: once the call left, the tool may be running,
// so a second send could do it twice. No SDK import, so it runs under `node --test`.

export interface Leg<C> { connect(url: string): Promise<C>; close(c: C): Promise<void>; }

export async function tryLegs<C, T>(urls: string[], leg: Leg<C>, run: (c: C) => Promise<T>, retrySent: boolean, tag: (err: unknown) => string): Promise<T> {
  const errors: string[] = [];
  for (const url of urls) {
    let client: C | undefined;
    let sent = false;
    try {
      client = await leg.connect(url);
      sent = true;
      return await run(client);
    } catch (err) {
      errors.push(`${url}: ${tag(err)}${err instanceof Error ? err.message : String(err)}`);
      if (sent && !retrySent) {
        errors.push("not retried: the call was already sent and may still be running; check the backend's audit log before calling again");
        break;
      }
    } finally {
      if (client !== undefined) await leg.close(client).catch(() => {});
    }
  }
  throw new Error(errors.join(" | ") || "no endpoint configured");
}
