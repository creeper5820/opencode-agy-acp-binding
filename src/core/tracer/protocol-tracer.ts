import {
  TRACE_COALESCE_MS,
  TRACE_GLOBAL_LIMIT,
  TRACE_MAX_PAYLOAD_CHARS,
  TRACE_SESSION_LIMIT,
} from "../../shared/constants.js";
import type {
  TraceChannel,
  TraceDirection,
  TraceFrameDetail,
  TraceFrameSummary,
  TraceKind,
  TraceStatus,
} from "../../shared/types.js";
import { type PersistedTraceFrame, TraceDiskStore } from "./trace-store.js";

export interface TracePushEvent {
  mode: "append" | "update";
  frame: TraceFrameSummary;
}

export interface AcpTraceInput {
  sessionID: string;
  agySessionId?: string;
  direction: "tx" | "rx";
  kind: "request" | "response" | "notification" | "error";
  id?: string | number;
  method?: string;
  payload: unknown;
  bytes: number;
  durationMs?: number;
}

export interface McpTraceInput {
  sessionID: string;
  agySessionId?: string;
  direction: "tx" | "rx";
  kind: "request" | "response" | "error";
  method: string;
  status: TraceStatus;
  summary: string;
  payload: unknown;
  bytes: number;
  durationMs?: number;
}

interface StoredFrame {
  summary: TraceFrameSummary;
  payload: string;
  truncated: boolean;
}

interface CoalesceSlot {
  seq: number;
  sessionID: string;
  streamKind: "thought" | "text";
  text: string;
  chunks: number;
  bytes: number;
  dirty: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

function redactAndFormat(value: unknown, secrets: readonly string[]): { text: string; truncated: boolean } {
  const sanitized = sanitizeDeep(value, 0);
  let serialized: string;
  try {
    serialized = typeof sanitized === "string" ? sanitized : JSON.stringify(sanitized, null, 2);
  } catch {
    serialized = String(sanitized);
  }
  for (const secret of secrets) {
    if (secret && serialized.includes(secret)) {
      serialized = serialized.split(secret).join("[REDACTED]");
    }
  }
  serialized = serialized.replace(/Bearer\s+[A-Za-z0-9._-]{16,}/g, "Bearer [REDACTED]");
  if (serialized.length > TRACE_MAX_PAYLOAD_CHARS) {
    return {
      text: `${serialized.slice(0, TRACE_MAX_PAYLOAD_CHARS)}\n... [truncated: total ${serialized.length} chars]`,
      truncated: true,
    };
  }
  return { text: serialized, truncated: false };
}

function sanitizeDeep(val: unknown, depth: number): unknown {
  if (depth > 8 || val === null || val === undefined || typeof val !== "object") {
    return val;
  }
  if (Array.isArray(val)) {
    return val.map((item) => sanitizeDeep(item, depth + 1));
  }
  const rec = val as Record<string, unknown>;
  if (
    (rec.type === "image" || rec.type === "audio") &&
    typeof rec.data === "string" &&
    rec.data.length > 128
  ) {
    return {
      ...rec,
      data: `[base64 ${typeof rec.mimeType === "string" ? rec.mimeType : rec.type} ${Math.round((rec.data.length * 3) / 4 / 1024)}KB]`,
    };
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (/token|authorization|apikey|api_key|secret|password/i.test(k) && typeof v === "string") {
      out[k] = "[REDACTED]";
    } else {
      out[k] = sanitizeDeep(v, depth + 1);
    }
  }
  return out;
}

function summarizeAcp(input: AcpTraceInput): { method: string; summary: string; status: TraceStatus } {
  const raw = input.payload as Record<string, any> | undefined;
  const method = input.method ?? "rpc";

  if (input.kind === "error") {
    const errMsg = raw?.error?.message ?? "error";
    return { method, summary: `ERR: ${String(errMsg).slice(0, 80)}`, status: "error" };
  }

  if (method === "session/update") {
    const update = raw?.params?.update as Record<string, any> | undefined;
    const kind = typeof update?.sessionUpdate === "string" ? update.sessionUpdate : "update";
    if (kind === "usage_update") {
      const used = typeof update?.used === "number" ? update.used : undefined;
      const size = typeof update?.size === "number" ? update.size : undefined;
      const tu = update?._meta?.antigravity?.turnUsage as Record<string, number> | undefined;
      const parts: string[] = [];
      if (used !== undefined) {
        parts.push(size ? `ctx ${Math.round(used / 1000)}k/${Math.round(size / 1000)}k` : `ctx ${used}`);
      }
      if (tu?.cachedReadTokens) {
        parts.push(`cache ${Math.round(tu.cachedReadTokens / 1000)}k`);
      }
      return { method: "update:usage", summary: parts.join(" · ") || "usage_update", status: "ok" };
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      const name = update?.name ?? update?.toolCallId ?? "tool";
      const targetTool =
        update?.rawInput && typeof update.rawInput === "object"
          ? (update.rawInput as { ToolName?: string }).ToolName
          : undefined;
      const statusText = update?.status ? ` [${update.status}]` : "";
      return {
        method: `update:${kind}`,
        summary: `${targetTool ? `${name}→${targetTool}` : name}${statusText}`,
        status: update?.status === "failed" ? "error" : "ok",
      };
    }
    if (kind === "config_option_update") {
      const opts = Array.isArray(update?.configOptions) ? update.configOptions : [];
      const brief = opts
        .map((o: any) => `${o.id}=${o.currentValue}`)
        .filter(Boolean)
        .join(", ");
      return { method: "update:config", summary: brief || "config updated", status: "ok" };
    }
    return { method: `update:${kind}`, summary: kind, status: "ok" };
  }

  if (method === "session/prompt") {
    if (input.direction === "tx") {
      const blocks = Array.isArray(raw?.params?.prompt) ? raw.params.prompt : [];
      const hasMeta = blocks.some(
        (b: any) =>
          b?.type === "text" && typeof b.text === "string" && b.text.includes("<opencode-meta-update"),
      );
      const hasCheckpoint = blocks.some(
        (b: any) =>
          b?.type === "text" && typeof b.text === "string" && b.text.includes("<conversation-checkpoint>"),
      );
      const tags = [
        hasCheckpoint ? "checkpoint" : undefined,
        hasMeta ? "meta-update" : undefined,
        `blocks=${blocks.length}`,
      ].filter(Boolean);
      return { method, summary: tags.join(" · "), status: "ok" };
    }
    const stop = raw?.result?.stopReason ?? "done";
    return { method, summary: `stop=${stop}`, status: stop === "end_turn" ? "ok" : "warning" };
  }

  if (method === "session/new" || method === "session/resume" || method === "session/fork") {
    if (input.direction === "tx") {
      const append = raw?.params?._meta?.antigravity?.systemPrompt?.append;
      const appendInfo = typeof append === "string" ? `sys=${Math.round(append.length / 1024)}KB` : "no-sys";
      return { method, summary: `${appendInfo}`, status: "ok" };
    }
    const sid = typeof raw?.result?.sessionId === "string" ? raw.result.sessionId.slice(0, 8) : "ok";
    const tier = raw?.result?._meta?.antigravity?.tier?.name;
    return { method, summary: tier ? `sid=${sid} · ${tier}` : `sid=${sid}`, status: "ok" };
  }

  if (method === "session/set_model") {
    const modelId = raw?.params?.modelId;
    return {
      method,
      summary: input.direction === "tx" ? String(modelId ?? "") : "ok",
      status: "ok",
    };
  }

  if (method === "session/set_config_option") {
    const p = raw?.params;
    return {
      method,
      summary: input.direction === "tx" ? `${p?.configId}=${p?.value}` : "ok",
      status: "ok",
    };
  }

  if (method === "session/request_permission" || method === "requestPermission") {
    if (input.direction === "rx") {
      const tc = raw?.params?.toolCall;
      const target = tc?.rawInput?.ToolName ? `${tc.name}→${tc.rawInput.ToolName}` : (tc?.name ?? "tool");
      return { method: "permission", summary: `ask ${target}`, status: "pending" };
    }
    const outcome = raw?.result?.outcome?.outcome ?? "cancelled";
    const optId = raw?.result?.outcome?.optionId ?? "";
    const denied = /reject|deny|cancel/i.test(`${outcome} ${optId}`);
    return {
      method: "permission",
      summary: denied ? `denied (${optId || outcome})` : `allowed (${optId || outcome})`,
      status: denied ? "denied" : "ok",
    };
  }

  return { method, summary: `${input.kind} (${input.bytes}B)`, status: "ok" };
}

/**
 * Real-time protocol wire tracer for ACP JSON-RPC, MCP Bridge, and lifecycle events.
 * Coalesces consecutive streaming text/thought chunks (~100ms throttle), redacts secrets
 * and base64 blobs, and maintains bounded ring buffers per session + globally.
 */
export class ProtocolTracer {
  private readonly coalesceMs: number;
  private readonly persistDebounceMs: number;
  private readonly diskStore?: TraceDiskStore;
  private readonly secrets: string[] = [];
  private readonly bySeq = new Map<number, StoredFrame>();
  private readonly bySession = new Map<string, number[]>();
  private readonly globalSeqs: number[] = [];
  private readonly coalesceSlots = new Map<string, CoalesceSlot>();
  private readonly hydratedSessions = new Set<string>();
  private readonly hydrating = new Map<string, Promise<void>>();
  private readonly dirtyPersistSessions = new Set<string>();
  private readonly persistTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly listeners = new Set<(event: TracePushEvent) => void>();
  private nextSeq = 1;

  constructor(opts?: { coalesceMs?: number; persistDir?: string; persistDebounceMs?: number }) {
    this.coalesceMs = opts?.coalesceMs ?? TRACE_COALESCE_MS;
    this.persistDebounceMs = opts?.persistDebounceMs ?? 500;
    this.diskStore = opts?.persistDir ? new TraceDiskStore(opts.persistDir) : undefined;
  }

  addSecret(secret: string | undefined): void {
    if (secret && !this.secrets.includes(secret)) {
      this.secrets.push(secret);
    }
  }

  onFrame(listener: (event: TracePushEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  recordAcp(input: AcpTraceInput): void {
    if (input.method === "session/update" && input.kind === "notification") {
      const update = (input.payload as any)?.params?.update as Record<string, any> | undefined;
      if (
        update?.sessionUpdate === "agent_thought_chunk" ||
        update?.sessionUpdate === "agent_message_chunk"
      ) {
        const text =
          update.content?.type === "text" && typeof update.content.text === "string"
            ? update.content.text
            : "";
        if (text) {
          this.coalesceStreamChunk(
            input.sessionID,
            input.agySessionId,
            update.sessionUpdate === "agent_thought_chunk" ? "thought" : "text",
            text,
            input.bytes,
          );
          return;
        }
      }
    }

    this.flushCoalesced(input.sessionID);
    const { method, summary, status } = summarizeAcp(input);
    this.appendFrame({
      sessionID: input.sessionID,
      agySessionId: input.agySessionId,
      channel: "acp",
      direction: input.direction,
      kind: input.kind,
      status,
      rpcId: input.id,
      method,
      summary,
      bytes: input.bytes,
      durationMs: input.durationMs,
      payload: input.payload,
    });
  }

  recordMcp(input: McpTraceInput): void {
    this.flushCoalesced(input.sessionID);
    this.appendFrame({
      sessionID: input.sessionID,
      agySessionId: input.agySessionId,
      channel: "mcp",
      direction: input.direction,
      kind: input.kind,
      status: input.status,
      method: input.method,
      summary: input.summary,
      bytes: input.bytes,
      durationMs: input.durationMs,
      payload: input.payload,
    });
  }

  recordSystemEvent(opts: {
    sessionID: string;
    agySessionId?: string;
    method: string;
    summary: string;
    payload: unknown;
    status?: TraceStatus;
  }): void {
    this.flushCoalesced(opts.sessionID);
    const serialized = JSON.stringify(opts.payload ?? {});
    this.appendFrame({
      sessionID: opts.sessionID,
      agySessionId: opts.agySessionId,
      channel: "system",
      direction: "internal",
      kind: "event",
      status: opts.status ?? "ok",
      method: opts.method,
      summary: opts.summary,
      bytes: Buffer.byteLength(serialized, "utf8"),
      payload: opts.payload,
    });
  }

  private coalesceStreamChunk(
    sessionID: string,
    agySessionId: string | undefined,
    streamKind: "thought" | "text",
    text: string,
    bytes: number,
  ): void {
    const existing = this.coalesceSlots.get(sessionID);
    if (existing && existing.streamKind === streamKind) {
      existing.text += text;
      existing.chunks++;
      existing.bytes += bytes;
      const stored = this.bySeq.get(existing.seq);
      if (stored) {
        stored.summary = {
          ...stored.summary,
          ts: Date.now(),
          chunks: existing.chunks,
          bytes: existing.bytes,
          summary: `×${existing.chunks} · ${existing.text.length} chars`,
        };
        const formatted = redactAndFormat(existing.text, this.secrets);
        stored.payload = formatted.text;
        stored.truncated = formatted.truncated;
      }
      existing.dirty = true;
      if (!existing.timer) {
        existing.timer = setTimeout(() => {
          existing.timer = undefined;
          if (existing.dirty) {
            existing.dirty = false;
            const s = this.bySeq.get(existing.seq);
            if (s) this.emit({ mode: "update", frame: s.summary });
            this.schedulePersist(sessionID);
          }
        }, this.coalesceMs);
        existing.timer.unref?.();
      }
      return;
    }

    this.flushCoalesced(sessionID);
    const seq = this.appendFrame({
      sessionID,
      agySessionId,
      channel: "acp",
      direction: "rx",
      kind: "notification",
      status: "ok",
      method: `stream:${streamKind}`,
      summary: `×1 · ${text.length} chars`,
      bytes,
      chunks: 1,
      payload: text,
    });
    this.coalesceSlots.set(sessionID, {
      seq,
      sessionID,
      streamKind,
      text,
      chunks: 1,
      bytes,
      dirty: false,
    });
  }

  flushCoalesced(sessionID: string): void {
    const slot = this.coalesceSlots.get(sessionID);
    if (!slot) return;
    if (slot.timer) clearTimeout(slot.timer);
    this.coalesceSlots.delete(sessionID);
    if (slot.dirty) {
      const stored = this.bySeq.get(slot.seq);
      if (stored) this.emit({ mode: "update", frame: stored.summary });
      this.schedulePersist(sessionID);
    }
  }

  /**
   * Lazily hydrates persisted trace frames for `sessionID` from disk so re-entering a
   * session after a restart immediately restores its Wire Feed & Payload history.
   */
  async hydrateSession(sessionID: string): Promise<void> {
    if (!this.diskStore?.canPersist(sessionID)) return;
    if (this.hydratedSessions.has(sessionID)) return;
    const inflight = this.hydrating.get(sessionID);
    if (inflight) return inflight;

    const run = (async () => {
      try {
        const persisted = await this.diskStore!.loadSession(sessionID);
        this.hydratedSessions.add(sessionID);
        if (persisted.length === 0) return;
        // Only populate if no live frames have already been recorded in this process
        if ((this.bySession.get(sessionID)?.length ?? 0) > 0) return;
        const list: number[] = [];
        this.bySession.set(sessionID, list);
        for (const item of persisted) {
          const seq = this.nextSeq++;
          const summary: TraceFrameSummary = { ...item.summary, seq, sessionID };
          this.bySeq.set(seq, {
            summary,
            payload: item.payload,
            truncated: item.truncated,
          });
          list.push(seq);
          this.globalSeqs.push(seq);
        }
        if (this.globalSeqs.length > TRACE_GLOBAL_LIMIT * 4) {
          this.globalSeqs.splice(0, this.globalSeqs.length - TRACE_GLOBAL_LIMIT * 4);
        }
      } finally {
        this.hydrating.delete(sessionID);
      }
    })();

    this.hydrating.set(sessionID, run);
    return run;
  }

  /** Immediately persists any buffered frames for `sessionID` to disk. */
  async flushSession(sessionID: string): Promise<void> {
    this.flushCoalesced(sessionID);
    const timer = this.persistTimers.get(sessionID);
    if (timer) {
      clearTimeout(timer);
      this.persistTimers.delete(sessionID);
    }
    this.dirtyPersistSessions.delete(sessionID);
    await this.writeSessionToDisk(sessionID);
  }

  private schedulePersist(sessionID: string): void {
    if (!this.diskStore?.canPersist(sessionID)) return;
    this.dirtyPersistSessions.add(sessionID);
    if (this.persistTimers.has(sessionID)) return;
    const timer = setTimeout(() => {
      this.persistTimers.delete(sessionID);
      if (!this.dirtyPersistSessions.delete(sessionID)) return;
      void this.writeSessionToDisk(sessionID);
    }, this.persistDebounceMs);
    timer.unref?.();
    this.persistTimers.set(sessionID, timer);
  }

  private async writeSessionToDisk(sessionID: string): Promise<void> {
    if (!this.diskStore?.canPersist(sessionID)) return;
    const seqs = this.bySession.get(sessionID) ?? [];
    const frames: PersistedTraceFrame[] = [];
    for (const seq of seqs) {
      const stored = this.bySeq.get(seq);
      if (stored) frames.push(stored);
    }
    await this.diskStore.saveSession(sessionID, frames);
  }

  private appendFrame(input: {
    sessionID: string;
    agySessionId?: string;
    channel: TraceChannel;
    direction: TraceDirection;
    kind: TraceKind;
    status: TraceStatus;
    rpcId?: string | number;
    method: string;
    summary: string;
    bytes: number;
    durationMs?: number;
    chunks?: number;
    payload: unknown;
  }): number {
    const seq = this.nextSeq++;
    const summary: TraceFrameSummary = {
      seq,
      ts: Date.now(),
      sessionID: input.sessionID,
      ...(input.agySessionId ? { agySessionId: input.agySessionId } : {}),
      channel: input.channel,
      direction: input.direction,
      kind: input.kind,
      status: input.status,
      ...(input.rpcId !== undefined ? { rpcId: input.rpcId } : {}),
      method: input.method,
      summary: input.summary,
      bytes: input.bytes,
      ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
      ...(input.chunks !== undefined ? { chunks: input.chunks } : {}),
    };
    const formatted = redactAndFormat(input.payload, this.secrets);
    this.bySeq.set(seq, { summary, payload: formatted.text, truncated: formatted.truncated });

    // Maintain session ring buffer
    let list = this.bySession.get(input.sessionID);
    if (!list) {
      list = [];
      this.bySession.set(input.sessionID, list);
    }
    list.push(seq);
    const evicted: number[] = [];
    if (list.length > TRACE_SESSION_LIMIT) {
      evicted.push(...list.splice(0, list.length - TRACE_SESSION_LIMIT));
    }

    // Maintain global ring buffer
    this.globalSeqs.push(seq);
    if (this.globalSeqs.length > TRACE_GLOBAL_LIMIT * 4) {
      evicted.push(...this.globalSeqs.splice(0, this.globalSeqs.length - TRACE_GLOBAL_LIMIT * 4));
    }

    // GC frames no longer referenced by either index
    if (evicted.length > 0) {
      const globalSet = new Set(this.globalSeqs);
      for (const oldSeq of evicted) {
        const frame = this.bySeq.get(oldSeq);
        if (!frame) continue;
        const sessList = this.bySession.get(frame.summary.sessionID);
        if (!globalSet.has(oldSeq) && !sessList?.includes(oldSeq)) {
          this.bySeq.delete(oldSeq);
        }
      }
    }

    this.emit({ mode: "append", frame: summary });
    this.schedulePersist(input.sessionID);
    return seq;
  }

  private emit(event: TracePushEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  getFrames(opts?: { sessionID?: string; afterSeq?: number; limit?: number; channel?: string }): {
    frames: TraceFrameSummary[];
    latestSeq: number;
  } {
    const seqList = opts?.sessionID ? (this.bySession.get(opts.sessionID) ?? []) : this.globalSeqs;
    const afterSeq = opts?.afterSeq ?? 0;
    const channel = opts?.channel && opts.channel !== "all" ? opts.channel : undefined;
    const limit = opts?.limit ?? 200;

    const filtered: TraceFrameSummary[] = [];
    for (const seq of seqList) {
      if (seq <= afterSeq) continue;
      const stored = this.bySeq.get(seq);
      if (!stored) continue;
      if (channel && stored.summary.channel !== channel) continue;
      filtered.push(stored.summary);
    }
    const sliced = filtered.length > limit ? filtered.slice(-limit) : filtered;
    return {
      frames: sliced,
      latestSeq: this.nextSeq - 1,
    };
  }

  getDetail(seq: number): TraceFrameDetail | undefined {
    const stored = this.bySeq.get(seq);
    if (!stored) return undefined;
    return {
      ...stored.summary,
      payload: stored.payload,
      truncated: stored.truncated,
    };
  }

  clear(sessionID?: string): void {
    if (sessionID) {
      this.flushCoalesced(sessionID);
      const timer = this.persistTimers.get(sessionID);
      if (timer) {
        clearTimeout(timer);
        this.persistTimers.delete(sessionID);
      }
      this.dirtyPersistSessions.delete(sessionID);
      this.hydratedSessions.add(sessionID);
      const list = this.bySession.get(sessionID) ?? [];
      this.bySession.delete(sessionID);
      const removeSet = new Set(list);
      for (let i = this.globalSeqs.length - 1; i >= 0; i--) {
        if (removeSet.has(this.globalSeqs[i]!)) this.globalSeqs.splice(i, 1);
      }
      for (const seq of list) this.bySeq.delete(seq);
      void this.diskStore?.deleteSession(sessionID);
      return;
    }
    for (const key of [...this.coalesceSlots.keys()]) this.flushCoalesced(key);
    for (const timer of this.persistTimers.values()) clearTimeout(timer);
    this.persistTimers.clear();
    this.dirtyPersistSessions.clear();
    this.bySession.clear();
    this.globalSeqs.length = 0;
    this.bySeq.clear();
    void this.diskStore?.deleteAll();
  }

  dispose(): void {
    for (const key of [...this.coalesceSlots.keys()]) this.flushCoalesced(key);
    for (const timer of this.persistTimers.values()) clearTimeout(timer);
    this.persistTimers.clear();
    for (const sid of [...this.dirtyPersistSessions]) {
      this.dirtyPersistSessions.delete(sid);
      void this.writeSessionToDisk(sid);
    }
    this.listeners.clear();
  }
}
