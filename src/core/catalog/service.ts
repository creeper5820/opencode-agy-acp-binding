import type {
  AcpBaseModelOption,
  AcpModelInfo,
  AcpTierInfo,
  CatalogModelEntry,
  CatalogSnapshot,
} from "../../shared/types.js";
import type { CatalogCacheLike } from "./cache.js";
import { buildCatalogModels, type ResolvedAgyModel, resolveTargetAgyModel } from "./variants.js";

export interface CatalogDiscoveryInput {
  availableModels: AcpModelInfo[];
  baseModels?: AcpBaseModelOption[];
  tier?: AcpTierInfo;
  contextLimit?: number;
}

export interface CatalogServiceOptions {
  cache?: CatalogCacheLike;
  onChanged?: (snapshot: CatalogSnapshot, catalogModelsChanged: boolean) => void;
  log?: (level: "info" | "warn", msg: string) => void;
}

function sameModels(a: readonly CatalogModelEntry[], b: readonly CatalogModelEntry[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Manages the dynamic model catalog with zero hardcoded models:
 * 1. Hydrates cached models immediately on startup so `opencode models` works immediately.
 * 2. Refreshes asynchronously in the background (deduplicated single-flight).
 * 3. Never clears cached models when a background refresh fails.
 * 4. Exposes `waitForInitialLoad()` so the first chat waits if initial refresh is still running.
 */
export class CatalogService {
  private readonly cache?: CatalogCacheLike;
  private readonly onChanged?: (snapshot: CatalogSnapshot, catalogModelsChanged: boolean) => void;
  private readonly log?: (level: "info" | "warn", msg: string) => void;

  private identity = "default";
  private snapshot: CatalogSnapshot = {
    phase: "loading",
    source: "none",
    models: [],
  };
  private inflightRefresh?: Promise<CatalogSnapshot>;
  private initialCompleted = false;
  private initialGate: Promise<void>;
  private resolveInitialGate!: () => void;

  constructor(opts: CatalogServiceOptions = {}) {
    this.cache = opts.cache;
    this.onChanged = opts.onChanged;
    this.log = opts.log;
    this.initialGate = new Promise<void>((resolve) => {
      this.resolveInitialGate = resolve;
    });
  }

  getSnapshot(): CatalogSnapshot {
    return {
      ...this.snapshot,
      models: this.snapshot.models.map((m) => ({ ...m, variants: [...m.variants] })),
    };
  }

  listModels(): CatalogModelEntry[] {
    return this.snapshot.models;
  }

  getTier(): AcpTierInfo | undefined {
    return this.snapshot.tier;
  }

  resolveModel(
    requestedModelId: string,
    requestedVariant?: string,
    explicitRawModelId?: string,
  ): ResolvedAgyModel {
    return resolveTargetAgyModel(
      this.snapshot.models,
      requestedModelId,
      requestedVariant,
      explicitRawModelId,
    );
  }

  /**
   * Loads persisted cache for `identity` immediately before registering the provider.
   * Does not hardcode any fallback model list when cache is empty.
   */
  async hydrateFromCache(identity: string): Promise<CatalogSnapshot> {
    this.identity = identity;
    const cached = await this.cache?.load(identity).catch(() => undefined);
    if (cached && cached.models.length > 0) {
      this.snapshot = {
        phase: "refreshing",
        source: "cache",
        models: cached.models,
        ...(cached.tier ? { tier: cached.tier } : {}),
        updatedAt: cached.updatedAt,
      };
      this.onChanged?.(this.getSnapshot(), true);
    } else {
      this.snapshot = {
        phase: "loading",
        source: "none",
        models: [],
      };
      this.onChanged?.(this.getSnapshot(), false);
    }
    return this.getSnapshot();
  }

  /**
   * Triggers a single-flight live refresh against `agy`.
   * Preserves existing cached models on failure.
   */
  refresh(identity: string, fetcher: () => Promise<CatalogDiscoveryInput>): Promise<CatalogSnapshot> {
    this.identity = identity;
    if (this.inflightRefresh) return this.inflightRefresh;

    const prevModels = this.snapshot.models;
    const { error: _clearedError, ...rest } = this.snapshot;
    this.snapshot = {
      ...rest,
      phase: prevModels.length > 0 ? "refreshing" : "loading",
    };
    this.onChanged?.(this.getSnapshot(), false);

    const run = (async () => {
      try {
        const live = await fetcher();
        const nextModels = buildCatalogModels({
          availableModels: live.availableModels,
          baseModels: live.baseModels,
          previousModels: this.snapshot.models,
          learnedContextLimit: live.contextLimit,
        });
        const modelsChanged = !sameModels(this.snapshot.models, nextModels);
        const now = Date.now();
        const nextTier = live.tier ?? this.snapshot.tier;
        this.snapshot = {
          phase: "ready",
          source: "live",
          models: nextModels,
          ...(nextTier ? { tier: nextTier } : {}),
          updatedAt: now,
        };
        if (nextModels.length > 0) {
          await this.cache
            ?.save(identity, {
              models: nextModels,
              tier: this.snapshot.tier,
              updatedAt: now,
            })
            .catch((err) => {
              this.log?.(
                "warn",
                `failed to save model catalog cache: ${err instanceof Error ? err.message : String(err)}`,
              );
            });
        }
        this.onChanged?.(this.getSnapshot(), modelsChanged);
        return this.getSnapshot();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.log?.("warn", `live model refresh failed: ${message}`);
        const hasCached = this.snapshot.models.length > 0;
        this.snapshot = {
          ...this.snapshot,
          phase: hasCached ? "ready" : "error",
          error: message,
        };
        this.onChanged?.(this.getSnapshot(), false);
        return this.getSnapshot();
      } finally {
        this.inflightRefresh = undefined;
        if (!this.initialCompleted) {
          this.initialCompleted = true;
          this.resolveInitialGate();
        }
      }
    })();

    this.inflightRefresh = run;
    return run;
  }

  /**
   * Merges fresh models/tier returned passively from an active `session/new` or `session/resume`.
   */
  async mergeObservedSessionMetadata(input: {
    availableModels?: readonly AcpModelInfo[];
    baseModels?: readonly AcpBaseModelOption[];
    tier?: AcpTierInfo;
    contextLimit?: number;
  }): Promise<boolean> {
    let changed = false;
    let modelsChanged = false;
    let nextModels = this.snapshot.models;

    if (input.availableModels && input.availableModels.length > 0) {
      const built = buildCatalogModels({
        availableModels: input.availableModels,
        baseModels: input.baseModels,
        previousModels: this.snapshot.models,
        learnedContextLimit: input.contextLimit,
      });
      if (!sameModels(this.snapshot.models, built)) {
        nextModels = built;
        modelsChanged = true;
        changed = true;
      }
    }

    const nextTier = input.tier ?? this.snapshot.tier;
    if (JSON.stringify(nextTier) !== JSON.stringify(this.snapshot.tier)) {
      changed = true;
    }

    if (!changed) return false;

    const now = Date.now();
    const { tier: _prevTier, ...rest } = this.snapshot;
    this.snapshot = {
      ...rest,
      phase: nextModels.length > 0 ? "ready" : this.snapshot.phase,
      source: nextModels.length > 0 ? "live" : this.snapshot.source,
      models: nextModels,
      ...(nextTier ? { tier: nextTier } : {}),
      updatedAt: now,
    };

    if (nextModels.length > 0) {
      await this.cache
        ?.save(this.identity, {
          models: nextModels,
          tier: nextTier,
          updatedAt: now,
        })
        .catch(() => {});
    }

    this.onChanged?.(this.getSnapshot(), modelsChanged);
    return modelsChanged;
  }

  /**
   * Records a real context window size learned from `usage_update.size`.
   */
  async updateContextLimit(modelOrRawId: string, size: number): Promise<boolean> {
    if (!Number.isFinite(size) || size <= 0) return false;
    const limit = Math.trunc(size);
    const target = this.snapshot.models.find(
      (m) =>
        m.id === modelOrRawId ||
        m.rawModelId === modelOrRawId ||
        m.variants.some((v) => v.rawModelId === modelOrRawId),
    );
    if (!target || target.contextLimit === limit) return false;
    target.contextLimit = limit;
    await this.cache
      ?.save(this.identity, {
        models: this.snapshot.models,
        tier: this.snapshot.tier,
        updatedAt: Date.now(),
      })
      .catch(() => {});
    this.onChanged?.(this.getSnapshot(), true);
    return true;
  }

  /**
   * Called before the first chat turn: waits until the initial live refresh settles
   * (or aborts / times out gracefully). Subsequent turns return immediately.
   */
  async waitForInitialLoad(signal?: AbortSignal, timeoutMs = 30_000): Promise<void> {
    if (this.initialCompleted) return;
    if (signal?.aborted) throw signal.reason ?? new Error("Aborted while loading model catalog");

    await new Promise<void>((resolve, reject) => {
      let done = false;
      const finish = (err?: unknown) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (err !== undefined) reject(err);
        else resolve();
      };
      const onAbort = () => finish(signal?.reason ?? new Error("Aborted while loading model catalog"));
      const timer = setTimeout(() => finish(), timeoutMs);
      timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
      void this.initialGate.then(() => finish());
    });
  }

  markInitialUnavailable(errorMessage: string): void {
    this.snapshot = {
      ...this.snapshot,
      phase: this.snapshot.models.length > 0 ? "ready" : "error",
      error: errorMessage,
    };
    this.onChanged?.(this.getSnapshot(), false);
    if (!this.initialCompleted) {
      this.initialCompleted = true;
      this.resolveInitialGate();
    }
  }
}
