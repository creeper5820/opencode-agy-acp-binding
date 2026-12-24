import { describe, expect, it } from "vitest";
import { buildCalibratedAiSdkUsage, ContextTracker } from "../../src/core/telemetry/context-tracker.js";
import { ProtocolTracer, type TracePushEvent } from "../../src/core/tracer/protocol-tracer.js";
import type { AutoCompactEvent } from "../../src/shared/types.js";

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

    tracer.dispose();
  });
});
