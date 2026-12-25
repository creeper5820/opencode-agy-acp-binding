export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

/**
 * Recursively strips `undefined` object properties and normalizes non-finite
 * numbers (`NaN` / `Infinity`) so payloads satisfy strict JSON Schema / Effect
 * `Schema.Json` validation at OpenCode V2 RPC boundaries.
 */
export function sanitizeJsonValue(value: unknown): JsonValue | undefined {
  if (value === null) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) {
    return value.map((item) => {
      const clean = sanitizeJsonValue(item);
      return clean === undefined ? null : clean;
    });
  }
  if (typeof value === "object") {
    const out: JsonObject = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      const clean = sanitizeJsonValue(v);
      if (clean !== undefined) out[k] = clean;
    }
    return out;
  }
  return undefined;
}

export function sanitizeJsonObject<T extends object>(value: T): JsonObject {
  const clean = sanitizeJsonValue(value);
  if (clean && typeof clean === "object" && !Array.isArray(clean)) {
    return clean;
  }
  return {};
}
