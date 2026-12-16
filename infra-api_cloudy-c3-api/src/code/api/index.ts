import { createServer } from "node:http";
import { buildApp } from "./app.js";

const PORT = parseInt(process.env.PORT ?? "8081", 10);
const HOST = process.env.HOST ?? "0.0.0.0";
// #2129 extra mesh bind addresses (comma separated, never 0.0.0.0), e.g. oci-apps' wg-public 10.1.0.4: the phone on the old
// profile reaches only that mesh. Each gets the same routes and the same auth decision (req.ip is the real mesh source).
export const extraHosts = (process.env.HOST_EXTRA ?? "").split(",").map((h) => h.trim()).filter((h) => h !== "" && h !== "0.0.0.0" && h !== HOST);

async function main() {
  const app = await buildApp();

  await app.listen({ port: PORT, host: HOST });
  app.log.info(`C3 API v3.0.0 listening on ${HOST}:${PORT}`);
  app.log.info(`Swagger UI: http://${HOST}:${PORT}/docs`);

  for (const h of extraHosts) {
    const extra = createServer((req, res) => app.routing(req, res));
    try {
      await new Promise<void>((resolve, reject) => { extra.once("error", reject); extra.listen(PORT, h, () => resolve()); });
      app.log.info(`C3 API also listening on ${h}:${PORT}`);
    } catch (e) {
      // an address this VM does not have (yet) must never take the primary listener down with it
      app.log.error({ err: String(e) }, `C3 API could NOT listen on extra bind ${h}:${PORT}`);
    }
  }
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
