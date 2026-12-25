import { DEFAULT_CONTEXT_LIMIT, REVERT_ANCHOR_LIMIT } from "../../shared/constants.js";
import type {
  AutoCompactEvent,
  ContextMetrics,
  MetaStateSnapshot,
  SessionBindingSnapshot,
  SessionTransitionKind,
} from "../../shared/types.js";
import type { RevertAnchor, SessionRecord } from "./sync-planner.js";

const SESSION_PREFIX = "sessions/";
const ANCHOR_PREFIX = "anchors/";

export interface StorageBackendLike {
  get(key: string): Promise<unknown>;
  set(key: string, value: any): Promise<void>;
  remove?(key: string): Promise<void>;
}

export interface SessionStoreLike {
  get(sessionId: string): Promise<SessionRecord | undefined>;
  set(sessionId: string, record: SessionRecord): Promise<void>;
  delete(sessionId: string): Promise<void>;
  getAnchors(sessionId: string): Promise<RevertAnchor[]>;
  saveAnchor(sessionId: string, anchor: RevertAnchor): Promise<void>;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

function parseMetaState(raw: unknown): MetaStateSnapshot | undefined {
  if (!isObject(raw)) return undefined;
  if (typeof raw.agent !== "string") return undefined;
  if (!isStringArray(raw.activeTools) || !isStringArray(raw.registeredTools)) return undefined;
  if (!isObject(raw.systemEntries) || typeof raw.seq !== "number") return undefined;
  const entries: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw.systemEntries)) {
    if (typeof v === "string") entries[k] = v;
  }
  return {
    agent: raw.agent,
    activeTools: [...raw.activeTools],
    registeredTools: [...raw.registeredTools],
    systemEntries: entries,
    seq: raw.seq,
  };
}

const VALID_TRANSITIONS = new Set<SessionTransitionKind>([
  "new",
  "reused",
  "resumed",
  "forked_tip",
  "forked_mid_rebuild",
  "compact_rebuild",
  "revert_rebuild",
  "unrevert_resumed",
  "cwd_changed",
]);

function numOr(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function parseAutoCompact(raw: unknown): AutoCompactEvent | undefined {
  if (!isObject(raw)) return undefined;
  if (typeof raw.at !== "number" || typeof raw.fromTokens !== "number" || typeof raw.toTokens !== "number") {
    return undefined;
  }
  const reason = raw.reason === "explicit_signal" ? "explicit_signal" : "usage_drop";
  return { at: raw.at, fromTokens: raw.fromTokens, toTokens: raw.toTokens, reason };
}

function parseContextMetrics(raw: unknown): ContextMetrics | undefined {
  if (!isObject(raw)) return undefined;
  const lastAutoCompact = parseAutoCompact(raw.lastAutoCompact);
  return {
    used: numOr(raw.used, 0),
    size: numOr(raw.size, DEFAULT_CONTEXT_LIMIT),
    percent: numOr(raw.percent, 0),
    lastInputTokens: numOr(raw.lastInputTokens, 0),
    lastCacheReadTokens: numOr(raw.lastCacheReadTokens, 0),
    cacheHitRate: numOr(raw.cacheHitRate, 0),
    totalInputTokens: numOr(raw.totalInputTokens, 0),
    totalCacheReadTokens: numOr(raw.totalCacheReadTokens, 0),
    totalOutputTokens: numOr(raw.totalOutputTokens, 0),
    autoCompactCount: numOr(raw.autoCompactCount, 0),
    ...(lastAutoCompact ? { lastAutoCompact } : {}),
  };
}

function parseBindingSnapshot(raw: unknown): SessionBindingSnapshot | undefined {
  if (!isObject(raw)) return undefined;
  if (typeof raw.sessionID !== "string" || !raw.sessionID) return undefined;
  const context = parseContextMetrics(raw.context);
  if (!context) return undefined;
  const transition =
    typeof raw.lastTransition === "string" &&
    VALID_TRANSITIONS.has(raw.lastTransition as SessionTransitionKind)
      ? (raw.lastTransition as SessionTransitionKind)
      : "resumed";
  return {
    sessionID: raw.sessionID,
    ...(typeof raw.agySessionId === "string" ? { agySessionId: raw.agySessionId } : {}),
    ...(typeof raw.agent === "string" ? { agent: raw.agent } : {}),
    ...(typeof raw.modelId === "string" ? { modelId: raw.modelId } : {}),
    ...(typeof raw.thoughtLevel === "string" ? { thoughtLevel: raw.thoughtLevel } : {}),
    ...(typeof raw.rawAgyModelId === "string" ? { rawAgyModelId: raw.rawAgyModelId } : {}),
    reused: typeof raw.reused === "boolean" ? raw.reused : true,
    lastTransition: transition,
    metaSeq: numOr(raw.metaStateSeq ?? raw.metaSeq, 0),
    activity: typeof raw.activity === "string" ? raw.activity : "idle",
    context,
    updatedAt: numOr(raw.updatedAt, Date.now()),
  };
}

export function snapshotFromSessionRecord(sessionID: string, record: SessionRecord): SessionBindingSnapshot {
  if (record.binding) {
    const agent = record.binding.agent ?? record.metaState?.agent;
    const { agent: _prevAgent, ...rest } = record.binding;
    return {
      ...rest,
      sessionID,
      agySessionId: record.agySessionId,
      ...(agent ? { agent } : {}),
      metaSeq: record.metaState?.seq ?? record.binding.metaSeq,
      activity: "idle",
      updatedAt: record.updatedAt,
    };
  }
  const agent = record.metaState?.agent;
  return {
    sessionID,
    agySessionId: record.agySessionId,
    ...(agent ? { agent } : {}),
    reused: true,
    lastTransition: "resumed",
    metaSeq: record.metaState?.seq ?? 0,
    activity: "idle",
    context: {
      used: 0,
      size: DEFAULT_CONTEXT_LIMIT,
      percent: 0,
      lastInputTokens: 0,
      lastCacheReadTokens: 0,
      cacheHitRate: 0,
      totalInputTokens: 0,
      totalCacheReadTokens: 0,
      totalOutputTokens: 0,
      autoCompactCount: 0,
    },
    updatedAt: record.updatedAt,
  };
}

function parseRecord(raw: unknown): SessionRecord | undefined {
  const parsed = typeof raw === "string" ? safeJsonParse(raw) : raw;
  if (!isObject(parsed)) return undefined;
  if (typeof parsed.agySessionId !== "string" || !parsed.agySessionId) return undefined;
  if (typeof parsed.fingerprint !== "string") return undefined;
  if (!isStringArray(parsed.messageHashes)) return undefined;
  if (typeof parsed.interrupted !== "boolean") return undefined;
  if (typeof parsed.updatedAt !== "number" || !Number.isFinite(parsed.updatedAt)) return undefined;
  const metaState = parseMetaState(parsed.metaState);
  const binding = parseBindingSnapshot(parsed.binding);
  return {
    agySessionId: parsed.agySessionId,
    fingerprint: parsed.fingerprint,
    messageHashes: [...parsed.messageHashes],
    interrupted: parsed.interrupted,
    ...(isStringArray(parsed.submittedHashes) ? { submittedHashes: [...parsed.submittedHashes] } : {}),
    ...(typeof parsed.pendingTurn === "boolean" ? { pendingTurn: parsed.pendingTurn } : {}),
    ...(typeof parsed.deliveredCount === "number" ? { deliveredCount: parsed.deliveredCount } : {}),
    ...(metaState ? { metaState } : {}),
    ...(binding ? { binding } : {}),
    updatedAt: parsed.updatedAt,
  };
}

function parseAnchors(raw: unknown): RevertAnchor[] {
  const parsed = typeof raw === "string" ? safeJsonParse(raw) : raw;
  if (!Array.isArray(parsed)) return [];
  const out: RevertAnchor[] = [];
  for (const item of parsed) {
    if (!isObject(item)) continue;
    if (typeof item.agySessionId !== "string" || !item.agySessionId) continue;
    if (typeof item.fingerprint !== "string") continue;
    if (!isStringArray(item.messageHashes)) continue;
    if (typeof item.savedAt !== "number") continue;
    out.push({
      agySessionId: item.agySessionId,
      fingerprint: item.fingerprint,
      messageHashes: [...item.messageHashes],
      ...(parseMetaState(item.metaState) ? { metaState: parseMetaState(item.metaState) } : {}),
      savedAt: item.savedAt,
    });
  }
  return out;
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export class MemorySessionStore implements SessionStoreLike {
  private readonly records = new Map<string, SessionRecord>();
  private readonly anchors = new Map<string, RevertAnchor[]>();

  async get(sessionId: string): Promise<SessionRecord | undefined> {
    return this.records.get(sessionId);
  }

  async set(sessionId: string, record: SessionRecord): Promise<void> {
    this.records.set(sessionId, record);
  }

  async delete(sessionId: string): Promise<void> {
    this.records.delete(sessionId);
    this.anchors.delete(sessionId);
  }

  async getAnchors(sessionId: string): Promise<RevertAnchor[]> {
    return [...(this.anchors.get(sessionId) ?? [])];
  }

  async saveAnchor(sessionId: string, anchor: RevertAnchor): Promise<void> {
    const existing = (this.anchors.get(sessionId) ?? []).filter(
      (a) => a.agySessionId !== anchor.agySessionId,
    );
    existing.push(anchor);
    if (existing.length > REVERT_ANCHOR_LIMIT) {
      existing.splice(0, existing.length - REVERT_ANCHOR_LIMIT);
    }
    this.anchors.set(sessionId, existing);
  }
}

export class StorageSessionStore implements SessionStoreLike {
  private readonly backend: StorageBackendLike;

  constructor(backend: StorageBackendLike) {
    this.backend = backend;
  }

  async get(sessionId: string): Promise<SessionRecord | undefined> {
    try {
      const raw = await this.backend.get(`${SESSION_PREFIX}${sessionId}`);
      return parseRecord(raw);
    } catch {
      return undefined;
    }
  }

  async set(sessionId: string, record: SessionRecord): Promise<void> {
    await this.backend.set(`${SESSION_PREFIX}${sessionId}`, JSON.stringify(record));
  }

  async delete(sessionId: string): Promise<void> {
    await this.backend.remove?.(`${SESSION_PREFIX}${sessionId}`).catch(() => {});
    await this.backend.remove?.(`${ANCHOR_PREFIX}${sessionId}`).catch(() => {});
  }

  async getAnchors(sessionId: string): Promise<RevertAnchor[]> {
    try {
      const raw = await this.backend.get(`${ANCHOR_PREFIX}${sessionId}`);
      return parseAnchors(raw);
    } catch {
      return [];
    }
  }

  async saveAnchor(sessionId: string, anchor: RevertAnchor): Promise<void> {
    const existing = (await this.getAnchors(sessionId)).filter((a) => a.agySessionId !== anchor.agySessionId);
    existing.push(anchor);
    if (existing.length > REVERT_ANCHOR_LIMIT) {
      existing.splice(0, existing.length - REVERT_ANCHOR_LIMIT);
    }
    await this.backend.set(`${ANCHOR_PREFIX}${sessionId}`, JSON.stringify(existing));
  }
}
