import type { LanguageModelV3Usage } from "@ai-sdk/provider";
import { DEFAULT_CONTEXT_LIMIT } from "../../shared/constants.js";
import type {
  AcpSessionUpdate,
  AcpTurnUsage,
  AcpUsage,
  AutoCompactEvent,
  ContextMetrics,
} from "../../shared/types.js";

const AUTO_COMPACT_MIN_PREV_TOKENS = 20_000;
const AUTO_COMPACT_MIN_DROP_TOKENS = 12_000;
const AUTO_COMPACT_DROP_RATIO = 0.72;

const USAGE_KEYS = [
  "inputTokens",
  "cachedReadTokens",
  "cachedWriteTokens",
  "outputTokens",
  "thoughtTokens",
] as const;

type UsageKey = (typeof USAGE_KEYS)[number];
type UsageCounter = Record<UsageKey, number>;

function zeroCounter(): UsageCounter {
  return {
    inputTokens: 0,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    outputTokens: 0,
    thoughtTokens: 0,
  };
}

interface UsageUpdateMeta {
  antigravity?: {
    turnUsage?: AcpTurnUsage;
    compacted?: boolean;
    autoCompacted?: boolean;
  };
}

function readUsageMeta(u: AcpSessionUpdate): UsageUpdateMeta | undefined {
  if (u.sessionUpdate !== "usage_update") return undefined;
  const meta = (u as { _meta?: unknown })._meta;
  return meta && typeof meta === "object" ? (meta as UsageUpdateMeta) : undefined;
}

function validTurnUsage(u: AcpSessionUpdate): Partial<UsageCounter> | undefined {
  const raw = readUsageMeta(u)?.antigravity?.turnUsage;
  if (!raw || typeof raw !== "object") return undefined;
  const out: Partial<UsageCounter> = {};
  let hasPositive = false;
  for (const key of USAGE_KEYS) {
    const val = (raw as Record<string, unknown>)[key];
    if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
      out[key] = val;
      if (val > 0) hasPositive = true;
    }
  }
  return hasPositive ? out : undefined;
}

/**
 * Converts normalized token counts into an AI SDK `LanguageModelV3Usage` object.
 *
 * Importantly, `agy` can report `inputTokens` either inclusive of `cachedReadTokens`
 * (like CLI JSON `input_tokens: 14916, cache_read_tokens: 10084, total_tokens: 15753`)
 * or as non-cached input tokens; we calibrate against authoritative `contextUsed`
 * whenever available so OpenCode's context meter never double-counts, drops to 0,
 * or spikes to multi-round sums.
 */
export function buildCalibratedAiSdkUsage(opts: {
  raw?: Partial<AcpUsage>;
  authoritativeContextUsed?: number;
}): LanguageModelV3Usage {
  const rawInput = opts.raw?.inputTokens ?? 0;
  const cacheRead = opts.raw?.cachedReadTokens ?? 0;
  const cacheWrite = opts.raw?.cachedWriteTokens ?? 0;
  const output = opts.raw?.outputTokens ?? 0;
  const thought = opts.raw?.thoughtTokens ?? 0;
  const used = opts.authoritativeContextUsed;

  let totalInput: number;
  let noCache: number;
  let effectiveCacheRead = cacheRead;

  if (used !== undefined && used > 0) {
    // `usage_update.used` is agy's single authoritative current context occupancy.
    // OpenCode computes context bar from `inputTokens.total + outputTokens.total`.
    const expectedInput = Math.max(0, used - output);
    totalInput = expectedInput > 0 ? expectedInput : used;
    effectiveCacheRead = Math.min(cacheRead, totalInput);
    noCache = Math.max(0, totalInput - effectiveCacheRead - cacheWrite);
  } else if (rawInput > 0 || cacheRead > 0 || cacheWrite > 0) {
    // Handle both inclusive (`rawInput >= cacheRead` when agy includes cache in inputTokens)
    // and exclusive formats without ever double-counting cacheRead.
    if (rawInput >= cacheRead && cacheRead > 0) {
      totalInput = rawInput + cacheWrite;
      noCache = Math.max(0, rawInput - cacheRead);
    } else {
      noCache = rawInput;
      totalInput = rawInput + cacheRead + cacheWrite;
    }
  } else {
    return {
      inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: undefined, text: undefined, reasoning: undefined },
    };
  }

  return {
    inputTokens: {
      total: totalInput,
      noCache,
      cacheRead: effectiveCacheRead,
      cacheWrite,
    },
    outputTokens: {
      total: output,
      text: Math.max(0, output - thought),
      reasoning: thought,
    },
  };
}

export interface ContextTrackerOptions {
  initialSize?: number;
  now?: () => number;
  onAutoCompact?: (event: AutoCompactEvent) => void;
  onContextLimit?: (size: number) => void;
}

/**
 * Tracks authoritative `agy` context occupancy, cache hit rate, and detects
 * silent internal `agy` auto-compaction on the same `agySessionId`.
 */
export class ContextTracker {
  private readonly now: () => number;
  private readonly onAutoCompact?: (event: AutoCompactEvent) => void;
  private readonly onContextLimit?: (size: number) => void;

  private agySessionId?: string;
  private used = 0;
  private size: number;
  private lastInputTokens = 0;
  private lastCacheReadTokens = 0;
  private totalInputTokens = 0;
  private totalCacheReadTokens = 0;
  private totalOutputTokens = 0;
  private autoCompactCount = 0;
  private lastAutoCompact?: AutoCompactEvent;

  /** Set to true whenever `agy` internally auto-compacts; cleared once meta is reaffirmed. */
  needsMetaReaffirm = false;

  // Per-turn delta tracking
  private turnEmitted: UsageCounter = zeroCounter();
  private pendingTurnUsage?: Partial<UsageCounter>;

  constructor(opts: ContextTrackerOptions = {}) {
    this.size = opts.initialSize ?? DEFAULT_CONTEXT_LIMIT;
    this.now = opts.now ?? Date.now;
    this.onAutoCompact = opts.onAutoCompact;
    this.onContextLimit = opts.onContextLimit;
  }

  /** Called when a brand new `agy` session is opened (explicit reset, NOT auto-compact). */
  resetForSession(agySessionId: string, contextSize?: number): void {
    this.agySessionId = agySessionId;
    this.used = 0;
    if (contextSize && contextSize > 0) this.size = Math.trunc(contextSize);
    this.needsMetaReaffirm = false;
    this.turnEmitted = zeroCounter();
    this.pendingTurnUsage = undefined;
  }

  /** Restores persisted metrics when resuming the same `agySessionId` across restarts. */
  restoreFromMetrics(agySessionId: string, metrics: ContextMetrics): void {
    this.agySessionId = agySessionId;
    this.used = Math.max(0, Math.trunc(metrics.used));
    if (metrics.size > 0) this.size = Math.trunc(metrics.size);
    this.lastInputTokens = Math.max(0, Math.trunc(metrics.lastInputTokens));
    this.lastCacheReadTokens = Math.max(0, Math.trunc(metrics.lastCacheReadTokens));
    this.totalInputTokens = Math.max(0, Math.trunc(metrics.totalInputTokens));
    this.totalCacheReadTokens = Math.max(0, Math.trunc(metrics.totalCacheReadTokens));
    this.totalOutputTokens = Math.max(0, Math.trunc(metrics.totalOutputTokens));
    this.autoCompactCount = Math.max(0, Math.trunc(metrics.autoCompactCount));
    this.lastAutoCompact = metrics.lastAutoCompact ? { ...metrics.lastAutoCompact } : undefined;
    this.needsMetaReaffirm = false;
    this.turnEmitted = zeroCounter();
    this.pendingTurnUsage = undefined;
  }

  /** Called at the start of every new `session/prompt` turn. */
  beginTurn(): void {
    this.turnEmitted = zeroCounter();
    this.pendingTurnUsage = undefined;
  }

  /**
   * Processes every ACP `session/update` for usage metrics, context size learning,
   * and silent `agy` auto-compaction detection.
   */
  observeUpdate(agySessionId: string, update: AcpSessionUpdate): AutoCompactEvent | undefined {
    if (this.agySessionId !== agySessionId) {
      this.agySessionId = agySessionId;
      this.used = 0;
    }

    if (update.sessionUpdate !== "usage_update") {
      // Also watch for any explicit compaction notification event name from future agy releases
      if (/compact/i.test(update.sessionUpdate)) {
        const event: AutoCompactEvent = {
          at: this.now(),
          fromTokens: this.used,
          toTokens: this.used,
          reason: "explicit_signal",
        };
        this.recordAutoCompact(event);
        return event;
      }
      return undefined;
    }

    if (typeof update.size === "number" && Number.isFinite(update.size) && update.size > 0) {
      const nextSize = Math.trunc(update.size);
      if (nextSize !== this.size) {
        this.size = nextSize;
        this.onContextLimit?.(nextSize);
      }
    }

    const turnUsage = validTurnUsage(update);
    if (turnUsage) {
      this.pendingTurnUsage = turnUsage;
    }

    const meta = readUsageMeta(update);
    const explicitCompact =
      meta?.antigravity?.compacted === true || meta?.antigravity?.autoCompacted === true;

    let detected: AutoCompactEvent | undefined;
    if (typeof update.used === "number" && Number.isFinite(update.used) && update.used >= 0) {
      const prevUsed = this.used;
      const nextUsed = Math.trunc(update.used);

      if (explicitCompact && prevUsed > 0) {
        detected = {
          at: this.now(),
          fromTokens: prevUsed,
          toTokens: nextUsed,
          reason: "explicit_signal",
        };
      } else if (
        nextUsed > 0 &&
        prevUsed >= AUTO_COMPACT_MIN_PREV_TOKENS &&
        prevUsed - nextUsed >= AUTO_COMPACT_MIN_DROP_TOKENS &&
        nextUsed <= prevUsed * AUTO_COMPACT_DROP_RATIO
      ) {
        detected = {
          at: this.now(),
          fromTokens: prevUsed,
          toTokens: nextUsed,
          reason: "usage_drop",
        };
      }

      if (nextUsed > 0) {
        this.used = nextUsed;
      }
    } else if (explicitCompact) {
      detected = {
        at: this.now(),
        fromTokens: this.used,
        toTokens: this.used,
        reason: "explicit_signal",
      };
    }

    if (detected) {
      this.recordAutoCompact(detected);
    }
    return detected;
  }

  private recordAutoCompact(event: AutoCompactEvent): void {
    this.autoCompactCount++;
    this.lastAutoCompact = event;
    this.needsMetaReaffirm = true;
    this.onAutoCompact?.(event);
  }

  private consumeTurnDelta(cumulative?: Partial<AcpTurnUsage>): Partial<UsageCounter> {
    if (!cumulative) return {};
    const delta: Partial<UsageCounter> = {};
    for (const key of USAGE_KEYS) {
      const val = cumulative[key];
      if (typeof val !== "number" || !Number.isFinite(val)) continue;
      const step = Math.max(0, val - this.turnEmitted[key]);
      this.turnEmitted[key] += step;
      delta[key] = step;
    }
    return delta;
  }

  private updateCacheStats(usage: LanguageModelV3Usage, hasDelta: boolean): void {
    if (!hasDelta) return;
    const inp = usage.inputTokens.total ?? 0;
    const cacheRead = usage.inputTokens.cacheRead ?? 0;
    const out = usage.outputTokens.total ?? 0;
    if (inp > 0) {
      this.lastInputTokens = inp;
      this.lastCacheReadTokens = cacheRead;
      this.totalInputTokens += inp;
      this.totalCacheReadTokens += cacheRead;
    }
    if (out > 0) {
      this.totalOutputTokens += out;
    }
  }

  /**
   * Emits calibrated usage on an intermediate `tool-calls` pause.
   * Always preserves authoritative `used` occupancy so OpenCode's context display
   * never flashes to 0 between parallel or sequential tool calls.
   */
  takeStepUsage(): LanguageModelV3Usage {
    const hasDelta = this.pendingTurnUsage !== undefined;
    const delta = this.pendingTurnUsage ? this.consumeTurnDelta(this.pendingTurnUsage) : {};
    this.pendingTurnUsage = undefined;
    const calibrated = buildCalibratedAiSdkUsage({
      raw: delta,
      authoritativeContextUsed: this.used > 0 ? this.used : undefined,
    });
    this.updateCacheStats(calibrated, hasDelta);
    return calibrated;
  }

  /**
   * Emits calibrated usage at turn settlement (`end_turn` / final finish).
   * Reconciles cumulative `PromptResult.usage` against already-emitted step tokens
   * AND anchors `inputTokens.total` to `usage_update.used` so OpenCode's final
   * context bar matches `agy`'s actual context window occupancy.
   */
  reconcileFinalUsage(promptUsage?: AcpUsage): LanguageModelV3Usage {
    const delta = promptUsage ? this.consumeTurnDelta(promptUsage) : {};
    const hasDelta = Object.values(delta).some((v) => (v ?? 0) > 0);
    if (this.used === 0 && promptUsage) {
      const approx = (promptUsage.inputTokens ?? 0) + (promptUsage.outputTokens ?? 0);
      if (approx > 0) this.used = approx;
    }
    const calibrated = buildCalibratedAiSdkUsage({
      raw: delta,
      authoritativeContextUsed: this.used > 0 ? this.used : undefined,
    });
    this.updateCacheStats(calibrated, hasDelta);
    return calibrated;
  }

  getMetrics(): ContextMetrics {
    const percent = this.size > 0 ? Math.min(100, Math.round((this.used / this.size) * 1000) / 10) : 0;
    const cacheHitRate =
      this.lastInputTokens > 0
        ? Math.min(100, Math.round((this.lastCacheReadTokens / this.lastInputTokens) * 1000) / 10)
        : 0;
    return {
      used: this.used,
      size: this.size,
      percent,
      lastInputTokens: this.lastInputTokens,
      lastCacheReadTokens: this.lastCacheReadTokens,
      cacheHitRate,
      totalInputTokens: this.totalInputTokens,
      totalCacheReadTokens: this.totalCacheReadTokens,
      totalOutputTokens: this.totalOutputTokens,
      autoCompactCount: this.autoCompactCount,
      ...(this.lastAutoCompact ? { lastAutoCompact: this.lastAutoCompact } : {}),
    };
  }
}
