import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { StorageSessionStore, snapshotFromSessionRecord } from "../../src/core/sync/anchor-store.js";
import { buildCalibratedAiSdkUsage, ContextTracker } from "../../src/core/telemetry/context-tracker.js";
import { ProtocolTracer, type TracePushEvent } from "../../src/core/tracer/protocol-tracer.js";
import { StatusHub } from "../../src/provider/status-hub.js";
import type {
  AutoCompactEvent,
  BindingStatusSnapshot,
  SessionBindingSnapshot,
} from "../../src/shared/types.js";

describe("ContextTracker: usage calibration & agy auto-compact detection", () => {
  it("never double-counts inclusive cache reads and anchors context bar to authoritative usage_update.used", () => {
    // agy inclusive case: inputTokens=14916 already includes cachedReadTokens=10084
    const u1 = buildCalibratedAiSdkUsage({
      raw: { inputTokens: 14_916, cachedReadTokens: 10_084, outputTokens: 837 },
    });
    expect(u1.inputTokens.total).toBe(14_916);
    expect(u1.inputTokens.cacheRead).toBe(10_084);
    expect(u1.inputTokens.noCache).toBe(4_832);

    // Authoritative used=85_000 prevents context display from dropping to 0 on parallel tool calls
    const tracker = new ContextTracker({ initialSize: 1_048_576 });
    tracker.resetForSession("agy-s1");
    tracker.beginTurn();
    tracker.observeUpdate("agy-s1", {
      sessionUpdate: "usage_update",
      used: 85_000,
      size: 1_048_576,
      _meta: {
        antigravity: {
          turnUsage: { inputTokens: 84_500, cachedReadTokens: 70_000, outputTokens: 500 },
        },
      },
    });

    const step1 = tracker.takeStepUsage();
    expect(step1.inputTokens.total).toBe(84_500);
    expect(step1.inputTokens.cacheRead).toBe(70_000);

    // Second parallel tool call with no fresh usage_update still preserves real 85k occupancy
    // and does NOT wipe lastCacheReadTokens or double-count totalInputTokens!
    const step2 = tracker.takeStepUsage();
    expect(step2.inputTokens.total).toBe(85_000);
    expect(tracker.getMetrics().lastCacheReadTokens).toBe(70_000);
    expect(tracker.getMetrics().totalInputTokens).toBe(84_500);

    // Final reconcile with small residual keeps real occupancy anchored
    const finalUsage = tracker.reconcileFinalUsage({
      inputTokens: 84_500,
      cachedReadTokens: 70_000,
      outputTokens: 600,
    });
    expect(finalUsage.inputTokens.total).toBe(84_900);
    expect(tracker.getMetrics().used).toBe(85_000);
  });

  it("detects silent agy internal auto-compaction on the same session and flags meta reaffirmation", () => {
    const events: AutoCompactEvent[] = [];
    const tracker = new ContextTracker({
      initialSize: 1_048_576,
      onAutoCompact: (e) => events.push(e),
    });

    tracker.resetForSession("agy-s1");
    tracker.observeUpdate("agy-s1", { sessionUpdate: "usage_update", used: 180_000, size: 1_048_576 });
    expect(events).toHaveLength(0);

    // Sudden drop on the SAME agySessionId (180k -> 24k)
    tracker.observeUpdate("agy-s1", { sessionUpdate: "usage_update", used: 24_000, size: 1_048_576 });
    expect(events).toHaveLength(1);
    expect(events[0]!.fromTokens).toBe(180_000);
    expect(events[0]!.toTokens).toBe(24_000);
    expect(events[0]!.reason).toBe("usage_drop");
    expect(tracker.needsMetaReaffirm).toBe(true);
    expect(tracker.getMetrics().autoCompactCount).toBe(1);

    // Explicit session reset does NOT false-trigger auto-compact
    tracker.resetForSession("agy-s2");
    tracker.observeUpdate("agy-s2", { sessionUpdate: "usage_update", used: 5_000, size: 1_048_576 });
    expect(events).toHaveLength(1);
  });
});

describe("ProtocolTracer: coalescing, redaction, and ring buffer", () => {
  it("coalesces streaming chunks, redacts secrets/base64, and serves full details on demand", () => {
    const pushed: TracePushEvent[] = [];
    const tracer = new ProtocolTracer({ coalesceMs: 10 });
    tracer.addSecret("super-secret-bridge-token-12345");
    tracer.onFrame((e) => pushed.push(e));

    tracer.recordAcp({
      sessionID: "ses-1",
      agySessionId: "agy-1",
      direction: "tx",
      kind: "request",
      id: 1,
      method: "session/prompt",
      bytes: 120,
      payload: {
        authorization: "Bearer super-secret-bridge-token-12345",
        params: {
          prompt: [
            { type: "text", text: "hello" },
            { type: "image", mimeType: "image/png", data: "A".repeat(400) },
          ],
        },
      },
    });

    // Stream 3 consecutive thought chunks -> coalesced into ONE frame
    for (const part of ["Think ", "step ", "1"]) {
      tracer.recordAcp({
        sessionID: "ses-1",
        agySessionId: "agy-1",
        direction: "rx",
        kind: "notification",
        method: "session/update",
        bytes: 40,
        payload: {
          params: { update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: part } } },
        },
      });
    }

    // Non-chunk frame flushes coalesced thought frame
    tracer.recordMcp({
      sessionID: "ses-1",
      agySessionId: "agy-1",
      direction: "rx",
      kind: "request",
      method: "tools/call(read)",
      status: "pending",
      summary: "read (42B)",
      payload: { name: "read", arguments: { path: "README.md" } },
      bytes: 42,
    });

    const { frames } = tracer.getFrames({ sessionID: "ses-1" });
    expect(frames).toHaveLength(3);
    expect(frames[0]!.method).toBe("session/prompt");
    expect(frames[1]!.method).toBe("stream:thought");
    expect(frames[1]!.chunks).toBe(3);
    expect(frames[2]!.channel).toBe("mcp");

    const promptDetail = tracer.getDetail(frames[0]!.seq)!;
    expect(promptDetail.payload).not.toContain("super-secret-bridge-token-12345");
    expect(promptDetail.payload).toContain("[REDACTED]");
    expect(promptDetail.payload).toContain("[base64 image/png");

    const thoughtDetail = tracer.getDetail(frames[1]!.seq)!;
    expect(thoughtDetail.payload).toBe("Think step 1");
    expect(pushed.some((e) => e.mode === "update")).toBe(true);

    // Frames from ses-1 must NEVER appear when querying ses-2
    expect(tracer.getFrames({ sessionID: "ses-2" }).frames).toHaveLength(0);

    tracer.dispose();
  });
});

describe("StatusHub: per-session isolation & live delta pushes", () => {
  it("isolates session snapshots by sessionID and pushes dirty/deleted session deltas", async () => {
    const tracer = new ProtocolTracer();
    const hub = new StatusHub(tracer);
    const emitted: BindingStatusSnapshot[] = [];
    hub.attachEmitter({
      emitStatus: (s) => emitted.push(s),
      emitTrace: () => {},
      emitAlert: () => {},
    });

    const emptyCtx = {
      used: 12_000,
      size: 1_048_576,
      percent: 1,
      lastInputTokens: 10_000,
      lastCacheReadTokens: 8_000,
      cacheHitRate: 80,
      totalInputTokens: 10_000,
      totalCacheReadTokens: 8_000,
      totalOutputTokens: 200,
      autoCompactCount: 0,
    };

    const snapA: SessionBindingSnapshot = {
      sessionID: "ses_A",
      agySessionId: "agy_A",
      agent: "build",
      modelId: "gemini-helium",
      thoughtLevel: "low",
      reused: true,
      lastTransition: "reused",
      metaSeq: 2,
      activity: "streaming",
      context: emptyCtx,
      updatedAt: Date.now(),
    };

    hub.updateSession(snapA);

    // Querying ses_A returns ses_A; querying ses_B returns undefined (no cross-session leakage)
    expect(hub.getSnapshot("ses_A").session?.sessionID).toBe("ses_A");
    expect(hub.getSnapshot("ses_B").session).toBeUndefined();

    // Wait for debounced push (40ms)
    await new Promise((r) => setTimeout(r, 80));
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.session).toBeUndefined();
    expect(emitted[0]!.sessions?.ses_A?.activity).toBe("streaming");
    expect(emitted[0]!.sessions?.ses_B).toBeUndefined();

    hub.deleteSession("ses_A");
    await new Promise((r) => setTimeout(r, 80));
    expect(emitted).toHaveLength(2);
    expect(emitted[1]!.deletedSessionIDs).toEqual(["ses_A"]);
    expect(hub.getSnapshot("ses_A").session).toBeUndefined();

    hub.dispose();
    tracer.dispose();
  });

  it("persists and hydrates session traces + binding telemetry across restarts without cross-session leakage", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "agy-trace-persist-"));
    try {
      // 1. Trace persistence & hydration across fresh ProtocolTracer instances
      const t1 = new ProtocolTracer({ persistDir: dir, persistDebounceMs: 20 });
      t1.addSecret("secret-token-xyz");
      t1.recordAcp({
        sessionID: "ses_persist_A",
        agySessionId: "agy-persist-1",
        direction: "tx",
        kind: "request",
        id: 1,
        method: "session/prompt",
        bytes: 80,
        payload: { token: "secret-token-xyz", text: "hello" },
      });
      t1.recordMcp({
        sessionID: "ses_persist_A",
        agySessionId: "agy-persist-1",
        direction: "tx",
        kind: "response",
        method: "tools/call(shell)",
        status: "ok",
        summary: "ok",
        payload: { text: "done" },
        bytes: 42,
        durationMs: 18,
      });
      await t1.flushSession("ses_persist_A");
      t1.dispose();

      // Fresh server instance hydrates ses_persist_A cleanly, while ses_persist_B stays empty
      const t2 = new ProtocolTracer({ persistDir: dir });
      await t2.hydrateSession("ses_persist_A");
      await t2.hydrateSession("ses_persist_B");

      const framesA = t2.getFrames({ sessionID: "ses_persist_A" }).frames;
      expect(framesA).toHaveLength(2);
      expect(framesA[0]!.method).toBe("session/prompt");
      expect(framesA[1]!.method).toBe("tools/call(shell)");
      const detail0 = t2.getDetail(framesA[0]!.seq)!;
      expect(detail0.payload).toContain("[REDACTED]");
      expect(detail0.payload).not.toContain("secret-token-xyz");
      expect(t2.getFrames({ sessionID: "ses_persist_B" }).frames).toHaveLength(0);

      // Clearing ses_persist_A also removes persisted disk file
      t2.clear("ses_persist_A");
      await new Promise((r) => setTimeout(r, 30));
      t2.dispose();

      const t3 = new ProtocolTracer({ persistDir: dir });
      await t3.hydrateSession("ses_persist_A");
      expect(t3.getFrames({ sessionID: "ses_persist_A" }).frames).toHaveLength(0);
      t3.dispose();

      // 2. Persisted SessionRecord.binding + ContextTracker restoration
      const kv = new Map<string, string>();
      const store = new StorageSessionStore({
        get: async (k) => kv.get(k),
        set: async (k, v) => {
          kv.set(k, String(v));
        },
        remove: async (k) => {
          kv.delete(k);
        },
      });

      const savedBinding: SessionBindingSnapshot = {
        sessionID: "ses_persist_A",
        agySessionId: "agy-persist-1",
        agent: "build",
        modelId: "gemini-4-neon",
        thoughtLevel: "xhigh",
        rawAgyModelId: "gemini-4-neon-xhigh",
        reused: true,
        lastTransition: "reused",
        metaSeq: 3,
        activity: "streaming",
        context: {
          used: 180_000,
          size: 1_048_576,
          percent: 17.2,
          lastInputTokens: 175_000,
          lastCacheReadTokens: 170_000,
          cacheHitRate: 97.1,
          totalInputTokens: 350_000,
          totalCacheReadTokens: 330_000,
          totalOutputTokens: 4_000,
          autoCompactCount: 0,
        },
        updatedAt: Date.now(),
      };

      await store.set("ses_persist_A", {
        agySessionId: "agy-persist-1",
        fingerprint: "fp-1",
        messageHashes: ["h1"],
        interrupted: false,
        binding: savedBinding,
        updatedAt: Date.now(),
      });

      const loaded = await store.get("ses_persist_A");
      expect(loaded?.binding?.modelId).toBe("gemini-4-neon");
      const restoredSnap = snapshotFromSessionRecord("ses_persist_A", loaded!);
      expect(restoredSnap.activity).toBe("idle");
      expect(restoredSnap.modelId).toBe("gemini-4-neon");
      expect(restoredSnap.thoughtLevel).toBe("xhigh");
      expect(restoredSnap.context.used).toBe(180_000);
      expect(restoredSnap.context.cacheHitRate).toBe(97.1);

      // ContextTracker seeded from persisted metrics keeps auto-compact detection working on resume
      const autoCompacts: AutoCompactEvent[] = [];
      const tracker = new ContextTracker({ onAutoCompact: (e) => autoCompacts.push(e) });
      tracker.restoreFromMetrics("agy-persist-1", restoredSnap.context);
      expect(tracker.getMetrics().used).toBe(180_000);
      expect(tracker.getMetrics().cacheHitRate).toBe(97.1);
      tracker.observeUpdate("agy-persist-1", {
        sessionUpdate: "usage_update",
        used: 25_000,
        size: 1_048_576,
      });
      expect(autoCompacts).toHaveLength(1);
      expect(autoCompacts[0]!.fromTokens).toBe(180_000);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
