import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { errorTag } from "./errclass.ts";

test("a refused connection is tagged with the cause fetch hides", async () => {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address() as { port: number };
  await new Promise<void>((r) => s.close(() => r()));
  const err = await fetch(`http://127.0.0.1:${port}/mcp`).then(() => null, (e) => e);
  assert.equal(errorTag(err), "[ECONNREFUSED] ");
});

test("an aborted request is a timeout", async () => {
  const s = createServer(() => {});
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address() as { port: number };
  const err = await fetch(`http://127.0.0.1:${port}/mcp`, { signal: AbortSignal.timeout(50) }).then(() => null, (e) => e);
  s.closeAllConnections();
  s.close();
  assert.equal(errorTag(err), "[TIMEOUT] ");
});

test("5xx and the SDK request timeout are tagged, anything else is not", () => {
  assert.equal(errorTag(Object.assign(new Error("Error POSTing to endpoint"), { code: 502 })), "[HTTP 502] ");
  assert.equal(errorTag(Object.assign(new Error("MCP error -32001: Request timed out"), { code: -32001 })), "[TIMEOUT] ");
  assert.equal(errorTag(Object.assign(new Error("Error POSTing to endpoint"), { code: 400 })), "");
  assert.equal(errorTag(new Error("Bad Request")), "");
  assert.equal(errorTag("fetch failed"), "");
});
