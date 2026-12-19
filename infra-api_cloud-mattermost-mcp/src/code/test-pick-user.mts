// #2201 mm_categories / categories listed the wrong user's sidebar: "diego" matched claude-haiku-ai first in the substring search.
// Run: node --experimental-strip-types test-pick-user.mts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pickUser } from "./users.ts";

const HAIKU = { id: "3iwr", username: "claude-haiku-ai", email: "claude-haiku@diegonmarcos.com" };
const OPUS = { id: "31tu", username: "claude-opus-ai", email: "claude-opus@diegonmarcos.com" };
const DIEGO = { id: "shy9", username: "diego", email: "me@diegonmarcos.com" };
let n = 0;
const t = (name: string, fn: () => void) => { fn(); n++; console.log(`ok - ${name}`); };
t("the exact username wins over an earlier substring hit (the live miss)", () => assert.equal(pickUser([HAIKU, OPUS, DIEGO], "diego")?.id, "shy9"));
t("an exact email, an id and an @name resolve too", () => {
  assert.equal(pickUser([HAIKU, DIEGO], "me@diegonmarcos.com")?.id, "shy9");
  assert.equal(pickUser([HAIKU, DIEGO], "shy9")?.id, "shy9");
  assert.equal(pickUser([HAIKU, DIEGO], "@Diego")?.id, "shy9");
});
t("no exact match: the first hit (a partial name still finds someone), none: null", () => {
  assert.equal(pickUser([HAIKU, OPUS], "claude")?.id, "3iwr");
  assert.equal(pickUser([], "x"), null);
});
t("every Mattermost tool of both packages resolves users through pickUser and none takes results[0] by hand", () => {
  for (const f of ["tools.ts", "meta.ts", "client.ts"]) {
    const s = readFileSync(new URL(f, import.meta.url), "utf8");
    assert.doesNotMatch(s, /results\[0\]\.id|data\[0\]\.id/, f);
  }
  const a = readFileSync(new URL("users.ts", import.meta.url), "utf8");
  const b = readFileSync(new URL("../../../infra-api_cloudy-apps-communication-mcp/src/code/mcp/mattermost/users.ts", import.meta.url), "utf8");
  assert.equal(a, b, "the communication-mcp copy of users.ts is identical");
  assert.doesNotMatch(readFileSync(new URL("../../../infra-api_cloudy-apps-communication-mcp/src/code/mcp/mattermost/meta.ts", import.meta.url), "utf8"), /results\[0\]\.id/);
});
console.log(`PASS ${n}`);
