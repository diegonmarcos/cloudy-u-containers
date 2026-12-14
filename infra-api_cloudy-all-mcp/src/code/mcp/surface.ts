// surface.ts — the router's ENTIRE tools/list (#2110). Fixed, small, and the only thing an agent loads.
// Budget: the serialized tools array stays under SURFACE_BUDGET_BYTES (about 500 tokens); guarded by
// src/test/test-mcp-catalogue.mjs with a mutant that adds a fifth tool. The old list_tools / call
// stay callable for existing clients but are never listed (LEGACY_HIDDEN).
export const SURFACE_BUDGET_BYTES = 2048;
export const SURFACE_NAMES = ["search_tools", "describe_tool", "call_tool", "list_servers"] as const;
export const LEGACY_HIDDEN = ["list_tools", "call"] as const;

export const SURFACE = [
  {
    name: "search_tools",
    description: "Find a fleet tool (GCP, OCI, Cloudflare, GitHub, VMs, Docker, mail, drive, phones, Workspace...). Loop: search_tools a keyword, describe_tool the best hit, call_tool it. Never assume a tool is missing before searching.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "what you need, e.g. 'grant gcp iam role'" },
        limit: { type: "integer", minimum: 1, maximum: 10, default: 5 },
      },
      required: ["query"],
    },
  },
  {
    name: "describe_tool",
    description: "Full description, access (read/write/admin), identity and input schema of one tool.",
    inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
  },
  {
    name: "call_tool",
    description: "Run one tool by name with args per its schema. Raw backend tool: name '<server>/<tool>'.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" }, args: { type: "object" } },
      required: ["name"],
    },
  },
  {
    name: "list_servers",
    description: "Backend servers behind this router, their aliases and tool counts.",
    inputSchema: { type: "object", properties: {} },
  },
];

export const surfaceBytes = (tools: unknown = SURFACE) => Buffer.byteLength(JSON.stringify(tools), "utf8");
