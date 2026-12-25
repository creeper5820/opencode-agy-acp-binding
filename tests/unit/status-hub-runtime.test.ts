import { describe, expect, it } from "vitest";
import { ProtocolTracer } from "../../src/core/tracer/protocol-tracer.js";
import { getSharedBindingRuntime } from "../../src/provider/runtime.js";
import { StatusHub, type StatusHubEmitter } from "../../src/provider/status-hub.js";
import type { BindingStatusSnapshot, SessionBindingSnapshot } from "../../src/shared/types.js";

function makeSessionSnap(sessionID: string, used: number, updatedAt: number): SessionBindingSnapshot {
  return {
    sessionID,
    agySessionId: "agy-1",
    agent: "build",
    modelId: "gemini-4-neon",
    reused: true,
    lastTransition: "reused",
    metaSeq: 1,
    activity: "idle",
    context: {
      used,
      size: 1_048_576,
      percent: Math.round((used / 1_048_576) * 1000) / 10,
      lastInputTokens: used,
      lastCacheReadTokens: Math.floor(used * 0.9),
      cacheHitRate: 90,
      totalInputTokens: used,
      totalCacheReadTokens: Math.floor(used * 0.9),
      totalOutputTokens: 500,
      autoCompactCount: 0,
    },
    updatedAt,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("Shared runtime and StatusHub multi-emitter fan-out", () => {
  it("returns the exact same process-wide shared runtime across calls", () => {
    const a = getSharedBindingRuntime();
    const b = getSharedBindingRuntime();
    expect(a).toBe(b);
    expect(a.statusHub).toBe(b.statusHub);
    expect(a.tracer).toBe(b.tracer);
    expect(a.poolRegistry).toBe(b.poolRegistry);
  });

  it("fans out status, trace, and alert events to all active emitters and isolates removal/errors", async () => {
    const tracer = new ProtocolTracer();
    const hub = new StatusHub(tracer);

    const statusA: BindingStatusSnapshot[] = [];
    const statusB: BindingStatusSnapshot[] = [];
    const tracesA: number[] = [];
    const tracesB: number[] = [];
    const alertsB: string[] = [];

    const failingEmitter: StatusHubEmitter = {
      emitStatus: () => {
        throw new Error("stale rpc channel");
      },
      emitTrace: () => {
        throw new Error("stale rpc channel");
      },
      emitAlert: () => {
        throw new Error("stale rpc channel");
      },
    };
    const detachFailing = hub.addEmitter(failingEmitter);
    const detachA = hub.addEmitter({
      emitStatus: (snap) => statusA.push(snap),
      emitTrace: (ev) => tracesA.push(ev.frame.seq),
      emitAlert: () => {},
    });
    const detachB = hub.addEmitter({
      emitStatus: (snap) => statusB.push(snap),
      emitTrace: (ev) => tracesB.push(ev.frame.seq),
      emitAlert: (alert) => alertsB.push(alert.title),
    });

    hub.updateSession(makeSessionSnap("ses_1", 100_000, 1_000));
    tracer.recordSystemEvent({
      sessionID: "ses_1",
      method: "session:test",
      summary: "ping",
      payload: {},
    });
    hub.emitAlert({ level: "info", title: "Reload Safe", message: "ok" });

    await sleep(70);

    expect(statusA).toHaveLength(1);
    expect(statusB).toHaveLength(1);
    expect(statusA[0]!.sessions?.ses_1?.context.used).toBe(100_000);
    expect(statusB[0]!.sessions?.ses_1?.context.used).toBe(100_000);
    expect(tracesA).toHaveLength(1);
    expect(tracesB).toHaveLength(1);
    expect(alertsB).toEqual(["Reload Safe"]);

    // Detaching one emitter (simulating hot-reload / location unload) must not disrupt others
    detachA();
    detachFailing();

    hub.updateSession(makeSessionSnap("ses_1", 166_000, 2_000));
    await sleep(70);

    expect(statusA).toHaveLength(1);
    expect(statusB).toHaveLength(2);
    expect(statusB[1]!.sessions?.ses_1?.context.used).toBe(166_000);

    detachB();
    hub.dispose();
    tracer.dispose();
  });

  it("refreshes seeded snapshots when newer records arrive and protects loaded account/catalog from empty resets", () => {
    const tracer = new ProtocolTracer();
    const hub = new StatusHub(tracer);

    hub.setAccount({
      state: "logged_in",
      identity: "alice@example.com",
      account: "alice@example.com",
    });
    hub.setAccount({
      state: "unknown",
      identity: "default",
      message: "Checking...",
    });
    expect(hub.getAccount().state).toBe("logged_in");

    hub.setCatalog({
      phase: "ready",
      source: "live",
      models: [
        {
          id: "gemini-4-neon",
          name: "Gemini Neon",
          family: "gemini",
          rawModelId: "gemini-4-neon-high",
          variants: [],
        },
      ],
    });
    hub.setCatalog({ phase: "loading", source: "none", models: [] });
    expect(hub.getSnapshot().catalog.models).toHaveLength(1);

    hub.seedSession(makeSessionSnap("ses_1", 99_684, 1_000));
    expect(hub.getSession("ses_1")?.context.used).toBe(99_684);

    // Older snapshot must not overwrite newer one
    hub.seedSession(makeSessionSnap("ses_1", 50_000, 900));
    expect(hub.getSession("ses_1")?.context.used).toBe(99_684);

    // Newer persisted snapshot refreshes stale memory cache
    hub.seedSession(makeSessionSnap("ses_1", 166_016, 2_000));
    expect(hub.getSession("ses_1")?.context.used).toBe(166_016);

    // Force refresh from active LiveSession always applies even within same ms
    hub.seedSession(makeSessionSnap("ses_1", 181_034, 2_000), true);
    expect(hub.getSession("ses_1")?.context.used).toBe(181_034);

    hub.dispose();
    tracer.dispose();
  });
});
