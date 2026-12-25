import { describe, expect, it } from "vitest";
import { parseAgyUsageOutput, parseLoginStatusOutput } from "../../src/acp/binary.js";
import { CatalogService } from "../../src/core/catalog/service.js";
import { buildCatalogModels } from "../../src/core/catalog/variants.js";
import { snapshotFromSessionRecord } from "../../src/core/sync/anchor-store.js";
import { ProtocolTracer } from "../../src/core/tracer/protocol-tracer.js";
import { StatusHub } from "../../src/provider/status-hub.js";
import { sanitizeJsonObject, sanitizeJsonValue } from "../../src/shared/json.js";

function assertStrictJsonValue(value: unknown, path = "$"): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    expect(Number.isFinite(value), `Non-finite number at ${path}`).toBe(true);
    return;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      assertStrictJsonValue(value[index], `${path}[${index}]`);
    }
    return;
  }
  if (typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      expect(entry, `Unexpected undefined property at ${path}.${key}`).not.toBeUndefined();
      assertStrictJsonValue(entry, `${path}.${key}`);
    }
    return;
  }
  throw new Error(`Invalid JSON value (${typeof value}) at ${path}`);
}

describe("RPC strict JSON compliance", () => {
  it("strips nested undefined properties and normalizes non-finite numbers", () => {
    const raw = {
      ok: true,
      missing: undefined,
      nested: {
        keep: "yes",
        drop: undefined,
        nan: Number.NaN,
        inf: Number.POSITIVE_INFINITY,
      },
      list: [1, undefined, { a: "x", b: undefined }],
    };

    const sanitized = sanitizeJsonObject(raw);
    assertStrictJsonValue(sanitized);
    expect(sanitized).toEqual({
      ok: true,
      nested: { keep: "yes", nan: null, inf: null },
      list: [1, null, { a: "x" }],
    });
    expect("missing" in sanitized).toBe(false);
    expect("drop" in (sanitized.nested as Record<string, unknown>)).toBe(false);
    expect(sanitizeJsonValue(undefined)).toBeUndefined();
  });

  it("produces strict JSON from parseAgyUsageOutput even when buckets omit reset_time and description", () => {
    const sample = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Claude and GPT models",
              buckets: [
                {
                  id: "3p-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 1,
                },
              ],
            },
          ],
        },
      },
    });

    const parsed = parseAgyUsageOutput(sample, 1_700_000_000_000);
    expect(parsed).toBeDefined();
    assertStrictJsonValue(parsed);
    const bucket = parsed!.groups[0]!.buckets[0]!;
    expect("resetTime" in bucket).toBe(false);
    expect("description" in bucket).toBe(false);
    expect("description" in parsed!.groups[0]!).toBe(false);
    expect("description" in parsed!).toBe(false);
  });

  it("produces strict JSON from login status, catalog refresh, session restore, and StatusHub snapshots", async () => {
    const account = parseLoginStatusOutput("Signed in as alice@example.com", "", 0);
    assertStrictJsonValue(account);
    expect("methodLabel" in account).toBe(false);
    expect("agyVersion" in account).toBe(false);

    const models = buildCatalogModels({
      availableModels: [{ modelId: "gemini-helium-low" }, { modelId: "gemini-helium-high" }],
    });
    assertStrictJsonValue(models);

    const observedCatalogs: unknown[] = [];
    const catalog = new CatalogService({
      onChanged: (snap) => observedCatalogs.push(snap),
    });
    await catalog.refresh("alice@example.com", async () => ({
      availableModels: [{ modelId: "gemini-helium-low" }, { modelId: "gemini-helium-high" }],
      baseModels: [],
    }));
    for (const snap of observedCatalogs) {
      assertStrictJsonValue(snap);
    }

    const restored = snapshotFromSessionRecord("ses_test", {
      agySessionId: "agy-1",
      fingerprint: "fp",
      messageHashes: [],
      interrupted: false,
      updatedAt: 1_700_000_000_000,
    });
    assertStrictJsonValue(restored);
    expect("agent" in restored).toBe(false);

    const tracer = new ProtocolTracer();
    const hub = new StatusHub(tracer);
    const alerts: unknown[] = [];
    hub.attachEmitter({
      emitStatus: () => {},
      emitTrace: () => {},
      emitAlert: (alert) => alerts.push(alert),
    });
    hub.setAccount(account);
    hub.setCatalog(catalog.getSnapshot());
    hub.updateSession(restored);
    hub.emitAlert({ level: "info", title: "Test", message: "No session", sessionID: undefined });

    assertStrictJsonValue(hub.getSnapshot("ses_test"));
    expect(alerts).toHaveLength(1);
    assertStrictJsonValue(alerts[0]);
    expect("sessionID" in (alerts[0] as Record<string, unknown>)).toBe(false);

    hub.dispose();
    tracer.dispose();
  });
});
