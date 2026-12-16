// Dependency-free JSON-Schema subset (type, enum, pattern, min/max, items, properties, required, additionalProperties, default).
// The same objects are the MCP tools' inputSchema and the validators of the agents' reports, so what a client is told is what is enforced.
export type Schema = {
  type?: "string" | "integer" | "number" | "boolean" | "array" | "object" | "null";
  enum?: readonly (string | number)[]; pattern?: string; minLength?: number; maxLength?: number; minimum?: number; maximum?: number;
  items?: Schema; minItems?: number; maxItems?: number; properties?: Record<string, Schema>; required?: readonly string[];
  additionalProperties?: boolean | Schema; default?: unknown; description?: string; oneOf?: readonly Schema[]; nullable?: boolean;
};

export function validate(s: Schema, v: unknown, path = "args"): { ok: boolean; value: unknown; errors: string[] } {
  const errors: string[] = [];
  const out = walk(s, v, path, errors);
  return { ok: errors.length === 0, value: out, errors };
}

function walk(s: Schema, v: unknown, p: string, e: string[]): unknown {
  if (v === undefined || v === null) {
    if (v === null && s.nullable) return null;
    if (v === undefined && s.default !== undefined) return s.default;
    e.push(`${p}: ${v === null ? "must not be null" : "is required"}`);
    return v;
  }
  if (s.oneOf) {
    const tries = s.oneOf.map((o) => { const x: string[] = []; const r = walk(o, v, p, x); return { x, r }; });
    const hit = tries.find((t) => t.x.length === 0);
    if (!hit) e.push(`${p}: matches none of the allowed types`);
    return hit ? hit.r : v;
  }
  switch (s.type) {
    case "string":
      if (typeof v !== "string") { e.push(`${p}: must be a string`); return v; }
      if (s.enum && !s.enum.includes(v)) e.push(`${p}: must be one of ${s.enum.join(", ")}`);
      if (s.pattern && !new RegExp(s.pattern).test(v)) e.push(`${p}: does not match ${s.pattern}`);
      if (s.minLength !== undefined && v.length < s.minLength) e.push(`${p}: shorter than ${s.minLength}`);
      if (s.maxLength !== undefined && v.length > s.maxLength) e.push(`${p}: longer than ${s.maxLength}`);
      return v;
    case "integer":
    case "number":
      if (typeof v !== "number" || !Number.isFinite(v) || (s.type === "integer" && !Number.isInteger(v))) { e.push(`${p}: must be ${s.type === "integer" ? "an integer" : "a number"}`); return v; }
      if (s.minimum !== undefined && v < s.minimum) e.push(`${p}: below ${s.minimum}`);
      if (s.maximum !== undefined && v > s.maximum) e.push(`${p}: above ${s.maximum}`);
      return v;
    case "boolean":
      if (typeof v !== "boolean") e.push(`${p}: must be a boolean`);
      return v;
    case "array": {
      if (!Array.isArray(v)) { e.push(`${p}: must be an array`); return v; }
      if (s.minItems !== undefined && v.length < s.minItems) e.push(`${p}: needs at least ${s.minItems} item(s)`);
      if (s.maxItems !== undefined && v.length > s.maxItems) e.push(`${p}: at most ${s.maxItems} item(s)`);
      return s.items ? v.map((x, i) => walk(s.items!, x, `${p}[${i}]`, e)) : v;
    }
    case "object": {
      if (typeof v !== "object" || Array.isArray(v)) { e.push(`${p}: must be an object`); return v; }
      const src = v as Record<string, unknown>; const out: Record<string, unknown> = {};
      for (const [k, ps] of Object.entries(s.properties ?? {})) {
        const req = s.required?.includes(k) ?? false;
        if (src[k] === undefined && !req && ps.default === undefined) continue;
        if (src[k] === undefined && !req) { out[k] = ps.default; continue; }
        out[k] = walk(ps, src[k], `${p}.${k}`, e);
      }
      for (const k of Object.keys(src)) {
        if (s.properties && k in s.properties) continue;
        if (s.additionalProperties === false) e.push(`${p}.${k}: unknown property`);
        else if (typeof s.additionalProperties === "object") out[k] = walk(s.additionalProperties, src[k], `${p}.${k}`, e);
        else out[k] = src[k];
      }
      return out;
    }
    default: return v;
  }
}

export const str = (extra: Partial<Schema> = {}): Schema => ({ type: "string", ...extra });
export const bool = (extra: Partial<Schema> = {}): Schema => ({ type: "boolean", ...extra });
export const int = (minimum: number, maximum: number, extra: Partial<Schema> = {}): Schema => ({ type: "integer", minimum, maximum, ...extra });
export const obj = (properties: Record<string, Schema>, required: string[] = [], extra: Partial<Schema> = {}): Schema => ({ type: "object", properties, required, additionalProperties: false, ...extra });
