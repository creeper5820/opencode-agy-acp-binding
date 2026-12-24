import type { BridgeToolDef, JSONSchema7 } from "../shared/types.js";

export const SIGNATURE_MAX_CHARS = 320;

function formatType(schema: unknown, depth = 0): string {
  if (!schema || typeof schema !== "object") return "any";
  const s = schema as JSONSchema7;
  if (Array.isArray(s.enum) && s.enum.length > 0) {
    const vals = s.enum.slice(0, 6).map((v) => JSON.stringify(v));
    return s.enum.length > 6 ? `${vals.join("|")}|...` : vals.join("|");
  }
  if (Array.isArray(s.anyOf) && s.anyOf.length > 0) {
    return s.anyOf
      .slice(0, 4)
      .map((item) => formatType(item, depth + 1))
      .join("|");
  }
  if (Array.isArray(s.oneOf) && s.oneOf.length > 0) {
    return s.oneOf
      .slice(0, 4)
      .map((item) => formatType(item, depth + 1))
      .join("|");
  }
  const t = s.type;
  if (Array.isArray(t)) return t.join("|");
  if (t === "array") {
    return `[${formatType(s.items, depth + 1)}]`;
  }
  if (t === "object" || (s.properties && typeof s.properties === "object")) {
    if (depth >= 2) return "object";
    const props = s.properties as Record<string, unknown> | undefined;
    if (!props || Object.keys(props).length === 0) return "object";
    const required = new Set(Array.isArray(s.required) ? s.required.map(String) : []);
    const entries = Object.entries(props)
      .slice(0, 6)
      .map(([k, v]) => `${k}${required.has(k) ? "" : "?"}: ${formatType(v, depth + 1)}`);
    if (Object.keys(props).length > 6) entries.push("...");
    return `{${entries.join(", ")}}`;
  }
  if (typeof t === "string") return t;
  return "any";
}

/**
 * Compact deterministic call signature for an OpenCode tool, e.g.:
 * `read(path: string, offset?: integer, limit?: integer)`
 */
export function toolSignature(tool: BridgeToolDef): string {
  const schema = tool.inputSchema;
  const props =
    schema && typeof schema.properties === "object" && schema.properties !== null
      ? (schema.properties as Record<string, unknown>)
      : undefined;
  if (!props || Object.keys(props).length === 0) return tool.name;

  const required = new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
  const keys = Object.keys(props);
  const parts = keys.map((k) => `${k}${required.has(k) ? "" : "?"}: ${formatType(props[k], 1)}`);
  const full = `${tool.name}(${parts.join(", ")})`;
  if (full.length <= SIGNATURE_MAX_CHARS) return full;
  return `${full.slice(0, SIGNATURE_MAX_CHARS - 4)}...)`;
}

/**
 * Renders a stable, name-sorted signature index of all tools for prompt-cache stability.
 */
export function renderToolSignatureIndex(tools: readonly BridgeToolDef[]): string {
  const sorted = [...tools].sort((a, b) => a.name.localeCompare(b.name));
  return sorted.map((t) => `- ${toolSignature(t)}`).join("\n");
}
