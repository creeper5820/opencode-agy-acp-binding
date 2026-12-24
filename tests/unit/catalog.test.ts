import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DiskCatalogCache } from "../../src/core/catalog/cache.js";
import { CatalogService } from "../../src/core/catalog/service.js";
import { buildCatalogModels, resolveTargetAgyModel } from "../../src/core/catalog/variants.js";

const SAMPLE_AVAILABLE = [
  { modelId: "gemini-helium-high", name: "Gemini Helium (High)" },
  { modelId: "gemini-helium-xhigh", name: "Gemini Helium (XHigh)" },
  { modelId: "gemini-helium-medium", name: "Gemini Helium (Medium)" },
  { modelId: "gemini-helium-low", name: "Gemini Helium (Low)" },
  { modelId: "gemini-4-carbon-medium", name: "Gemini Carbon (Medium)" },
  { modelId: "gemini-4-carbon-high", name: "Gemini Carbon (High)" },
  { modelId: "gemini-4-carbon-low", name: "Gemini Carbon (Low)" },
  { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
  { modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
  { modelId: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
  { modelId: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
  { modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
];

const SAMPLE_BASE = [
  { value: "gemini-helium", name: "Gemini Helium" },
  { value: "gemini-4-carbon", name: "Gemini Carbon" },
  { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
  { value: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
  { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
];

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("catalog variants & dynamic grouping", () => {
  it("groups ACP canonical baseModels with sorted thinking-level variants and preserves non-effort models", () => {
    const models = buildCatalogModels({
      availableModels: SAMPLE_AVAILABLE,
      baseModels: SAMPLE_BASE,
      learnedContextLimit: 1_048_576,
    });

    expect(models.map((m) => m.id)).toEqual([
      "gemini-helium",
      "gemini-4-carbon",
      "gemini-pro-orchestrator-neon",
      "gemini-pro-orchestrator",
      "claude-opus-5-5",
    ]);

    const helium = models.find((m) => m.id === "gemini-helium")!;
    expect(helium.name).toBe("Gemini Helium");
    expect(helium.defaultVariant).toBe("high");
    expect(helium.rawModelId).toBe("gemini-helium-high");
    expect(helium.variants.map((v) => v.id)).toEqual(["low", "medium", "high", "xhigh"]);
    expect(helium.contextLimit).toBe(1_048_576);

    const carbon = models.find((m) => m.id === "gemini-4-carbon")!;
    expect(carbon.defaultVariant).toBe("medium");
    expect(carbon.variants.map((v) => v.id)).toEqual(["low", "medium", "high"]);

    const orchNeon = models.find((m) => m.id === "gemini-pro-orchestrator-neon")!;
    expect(orchNeon.variants).toEqual([]);
    expect(orchNeon.rawModelId).toBe("gemini-pro-orchestrator-neon");
  });

  it("groups CLI-only models safely without misclassifying -neon suffix", () => {
    const models = buildCatalogModels({
      availableModels: SAMPLE_AVAILABLE,
    });

    const helium = models.find((m) => m.id === "gemini-helium")!;
    expect(helium.variants.map((v) => v.id)).toEqual(["low", "medium", "high", "xhigh"]);
    expect(helium.name).toBe("Gemini Helium");

    const orchNeon = models.find((m) => m.id === "gemini-pro-orchestrator-neon")!;
    expect(orchNeon).toBeDefined();
    expect(orchNeon.variants).toEqual([]);
  });

  it("resolves OpenCode model + variant cleanly to raw agy modelId & thoughtLevel", () => {
    const models = buildCatalogModels({
      availableModels: SAMPLE_AVAILABLE,
      baseModels: SAMPLE_BASE,
    });

    expect(resolveTargetAgyModel(models, "gemini-helium", "low")).toEqual({
      baseModelId: "gemini-helium",
      rawModelId: "gemini-helium-low",
      thoughtLevel: "low",
    });

    expect(resolveTargetAgyModel(models, "gemini-helium", undefined)).toEqual({
      baseModelId: "gemini-helium",
      rawModelId: "gemini-helium-high",
      thoughtLevel: "high",
    });

    expect(resolveTargetAgyModel(models, "gemini-helium-xhigh", undefined)).toEqual({
      baseModelId: "gemini-helium",
      rawModelId: "gemini-helium-xhigh",
      thoughtLevel: "xhigh",
    });
  });

  it("hydrates disk cache immediately, refreshes in background, awaits initial load on first chat, and never clears cache on error", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "agy-binding-cat-"));
    tempDirs.push(dir);
    const cache = new DiskCatalogCache(dir);

    // Cold start: zero hardcoded models, explicit loading phase
    const cold = new CatalogService({ cache });
    const coldSnap = await cold.hydrateFromCache("user@example.com");
    expect(coldSnap.phase).toBe("loading");
    expect(coldSnap.models).toEqual([]);

    // First chat waits while live refresh runs
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((r) => {
      releaseFetch = r;
    });
    const refreshPromise = cold.refresh("user@example.com", async () => {
      await fetchGate;
      return {
        availableModels: SAMPLE_AVAILABLE,
        baseModels: SAMPLE_BASE,
        tier: { name: "Google AI Ultra", id: "g1-ultra" },
      };
    });

    let waiterDone = false;
    const waiter = cold.waitForInitialLoad().then(() => {
      waiterDone = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(waiterDone).toBe(false);

    releaseFetch();
    await Promise.all([refreshPromise, waiter]);
    expect(waiterDone).toBe(true);
    expect(cold.listModels().length).toBe(5);
    expect(cold.getTier()?.name).toBe("Google AI Ultra");

    // Warm start: cache is immediately available before live refresh completes
    const warm = new CatalogService({ cache });
    const warmSnap = await warm.hydrateFromCache("user@example.com");
    expect(warmSnap.phase).toBe("refreshing");
    expect(warmSnap.source).toBe("cache");
    expect(warmSnap.models.length).toBe(5);
    expect(warmSnap.tier?.name).toBe("Google AI Ultra");

    // Refresh error must NOT wipe cached models
    const afterFail = await warm.refresh("user@example.com", async () => {
      throw new Error("network timeout");
    });
    expect(afterFail.models.length).toBe(5);
    expect(afterFail.phase).toBe("ready");
    expect(afterFail.error).toContain("network timeout");
  });
});
