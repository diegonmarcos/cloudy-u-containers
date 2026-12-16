#!/usr/bin/env tsx
// count_recent.ts — read-only: Gmail messages received since a given timestamp, read over IMAP with the account's
// Gmail app password (no OAuth, no service account, no GCP). Replaces the Gmail REST reader
// infra-api_google-workspace-mcp/src/code/gmail/count_recent.py for the cross-store reconciliation of the mail health
// run (cloudy-t-infra 1_cicd/src/ops/cloud-health-mail-full.sh). Not an MCP tool: a one-off operator/CI script.
//
// Same contract as the python reader it replaces:
//   count_recent.ts --since 2026-08-21T00:00:00Z               prints one integer (exact count)
//   count_recent.ts --since 2026-08-21T00:00:00Z --message-ids prints each Message-ID, one per line, angle brackets
//                                                              stripped; messages without one are counted on stderr
//   --user selects the account by e-mail (default me@diegonmarcos.com); nonzero exit + message on stderr on failure.
// Scope matches messages.list: "[Gmail]/All Mail" (every label incl. Sent, never Spam or Trash), Gmail query
// after:<epoch seconds> through X-GM-RAW (exact to the second, unlike IMAP SINCE which is date-only).
//
// RUN (inside the google-personal-mcp container on oci-apps; its env carries <ALIAS>_APP_PASSWORD from the vault):
//   docker cp count_recent.ts google-personal-mcp:/app/mcp/tools/others/count_recent.ts
//   docker exec google-personal-mcp node /app/node_modules/tsx/dist/cli.mjs /app/mcp/tools/others/count_recent.ts --since ...
import { withImap } from "../../shared/imap.js";
import { listAccounts } from "../../shared/config.js";

function arg(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}

async function main(): Promise<void> {
  const since = arg("--since");
  const wantIds = process.argv.includes("--message-ids");
  const user = (arg("--user", "me@diegonmarcos.com") as string).toLowerCase();
  if (!since) { console.error("--since is required"); process.exit(2); }
  const sinceMs = Date.parse(since);
  if (Number.isNaN(sinceMs)) { console.error(`invalid --since date: ${since}`); process.exit(2); }
  const epoch = Math.floor(sinceMs / 1000);
  const acc = listAccounts().find((a) => a.email.toLowerCase() === user);
  if (!acc) { console.error(`no configured account for ${user}`); process.exit(2); }

  try {
    const ids: string[] = [];
    let withoutId = 0;
    let count = 0;
    await withImap(acc.alias, async (client) => {
      const lock = await client.getMailboxLock("[Gmail]/All Mail");
      try {
        const uids = (await client.search({ gmraw: `after:${epoch}` } as any, { uid: true })) || [];
        count = uids.length;
        if (wantIds && uids.length) {
          // uid:true is the THIRD argument (see gmail_search.ts)
          for await (const msg of client.fetch(uids, { envelope: true } as any, { uid: true })) {
            const v = (msg.envelope?.messageId || "").trim().replace(/^</, "").replace(/>$/, "");
            if (v) ids.push(v); else withoutId++;
          }
        }
      } finally {
        lock.release();
      }
    });
    // collected before printing: a failure part-way exits non-zero with nothing on stdout
    if (wantIds) {
      if (withoutId) console.error(`messages without a Message-ID skipped: ${withoutId}`);
      process.stdout.write(ids.join("\n") + (ids.length ? "\n" : ""));
    } else {
      process.stdout.write(`${count}\n`);
    }
  } catch (e: any) {
    console.error(`gmail imap read failed: ${e?.responseText || e?.message || e}`);
    process.exit(1);
  }
}
main();
