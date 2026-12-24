import { randomUUID } from "node:crypto";
import type { LanguageModelV3CallOptions, LanguageModelV3Prompt } from "@ai-sdk/provider";
import { afterAll, describe, expect, it } from "vitest";
import { probeAgy, queryAgyUsage, queryLoginStatus } from "../../src/acp/binary.js";
import { discoverAgyMetadata } from "../../src/acp/discovery.js";
import { createAgyPluginInstaller } from "../../src/acp/plugin-installer.js";
import { AgyProcessPool } from "../../src/acp/process.js";
import { CatalogService } from "../../src/core/catalog/service.js";
import { MemorySessionStore } from "../../src/core/sync/anchor-store.js";
import { ProtocolTracer } from "../../src/core/tracer/protocol-tracer.js";
import { AgyBindingLanguageModel, type CapturedContextPayload } from "../../src/provider/language-model.js";
import type { LiveSession } from "../../src/provider/live-session.js";
import { StatusHub } from "../../src/provider/status-hub.js";
import {
  AGENT_HEADER,
  FORK_HEADER,
  KIND_HEADER,
  NONCE_HEADER,
  SESSION_HEADER,
  THOUGHT_LEVEL_HEADER,
} from "../../src/shared/constants.js";
import type { BridgeToolDef } from "../../src/shared/types.js";

const LIVE_ENABLED = process.env.AGY_LIVE_TEST === "1";

describe.skipIf(!LIVE_ENABLED)("Live agy integration (gemini-helium)", () => {
  const pool = new AgyProcessPool<LiveSession>();
  const tracer = new ProtocolTracer();
  const statusHub = new StatusHub(tracer);

  afterAll(async () => {
    await pool.disposeAll();
    statusHub.dispose();
    tracer.dispose();
  });

  it("discovers dynamic models with thinking variants, real tier, and quota via agy CLI", async () => {
    const probe = await probeAgy();
    expect(probe.status).toBe("ready");
    if (probe.status !== "ready") return;

    const account = await queryLoginStatus(probe.path, process.env, probe.version);
    expect(account.state).toBe("logged_in");

    const usage = await queryAgyUsage(probe.path);
    expect(usage.status).toBe("ready");
    expect(usage.groups.length).toBeGreaterThan(0);

    const discovered = await discoverAgyMetadata({
      agyPath: probe.path,
      cwd: process.cwd(),
    });
    expect(discovered.availableModels.length).toBeGreaterThan(0);

    const catalog = new CatalogService();
    await catalog.refresh(account.identity, async () => discovered);

    const helium = catalog.listModels().find((m) => m.id === "gemini-helium");
    expect(helium).toBeDefined();
    expect(helium!.variants.map((v) => v.id)).toContain("low");
    expect(helium!.variants.map((v) => v.id)).toContain("high");
    expect(catalog.getTier()?.name).toBeTruthy();
  }, 60_000);

  it("preserves agy session & cache across agent + thinking switches, piggybacks mid-tool steering, and supports tip fork", async () => {
    const probe = await probeAgy();
    if (probe.status !== "ready") throw new Error("agy CLI not ready");

    const account = await queryLoginStatus(probe.path, process.env, probe.version);
    expect(account.state).toBe("logged_in");

    const discovered = await discoverAgyMetadata({
      agyPath: probe.path,
      cwd: process.cwd(),
    });
    const catalog = new CatalogService();
    await catalog.refresh(account.identity, async () => discovered);

    const ensurePlugin = createAgyPluginInstaller({ agyPath: probe.path });
    const store = new MemorySessionStore();
    const captured = new Map<string, CapturedContextPayload>();

    const echoTool: BridgeToolDef = {
      name: "echo_probe",
      description: "Returns a fixed probe string",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
      },
    };
    const editTool: BridgeToolDef = {
      name: "write_probe",
      description: "Write probe tool (only active in build mode)",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    };

    const model = new AgyBindingLanguageModel("gemini-helium", {
      agyPath: () => probe.path,
      env: process.env,
      ensurePlugin,
      catalog,
      statusHub,
      pool,
      store,
      cwd: process.cwd(),
      resolveCwd: async () => process.cwd(),
      accountIdentity: () => account.identity,
      consumeCapturedContext: (nonce) => {
        const val = captured.get(nonce);
        if (val) captured.delete(nonce);
        return val;
      },
      getKnownToolsCatalog: () => [echoTool, editTool],
      log: () => {},
    });

    const sessionID = `live-${randomUUID().slice(0, 8)}`;

    const makeCallOptions = (opts: {
      sid: string;
      agent: string;
      variant: string;
      activeTools: BridgeToolDef[];
      systemEntries: Array<{ key: string; text: string }>;
      prompt: LanguageModelV3Prompt;
      forkFrom?: string;
    }): LanguageModelV3CallOptions => {
      const nonce = randomUUID();
      captured.set(nonce, {
        agent: opts.agent,
        systemEntries: opts.systemEntries,
        tools: opts.activeTools,
        activeToolNames: opts.activeTools.map((t) => t.name),
        variant: opts.variant,
        capturedAt: Date.now(),
      });
      return {
        prompt: opts.prompt,
        tools: opts.activeTools.map((t) => ({
          type: "function" as const,
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
        headers: {
          [SESSION_HEADER]: opts.sid,
          [KIND_HEADER]: "primary",
          [AGENT_HEADER]: opts.agent,
          [THOUGHT_LEVEL_HEADER]: opts.variant,
          [NONCE_HEADER]: nonce,
          ...(opts.forkFrom ? { [FORK_HEADER]: opts.forkFrom } : {}),
        },
      };
    };

    // === Turn 1: Plan mode, gemini-helium#low ===
    const p1: LanguageModelV3Prompt = [
      { role: "user", content: [{ type: "text", text: "Reply with the single word READY." }] },
    ];
    const r1 = await model.doGenerate(
      makeCallOptions({
        sid: sessionID,
        agent: "plan",
        variant: "low",
        activeTools: [echoTool],
        systemEntries: [{ key: "inst:root/AGENTS.md", text: "Be concise." }],
        prompt: p1,
      }),
    );
    const text1 = r1.content
      .filter((c) => c.type === "text")
      .map((c) => c.text)
      .join("");
    expect(text1.toUpperCase()).toContain("READY");
    expect(r1.usage.inputTokens.total).toBeGreaterThan(0);

    const liveAfter1 = pool.get(sessionID)!;
    const firstAgySessionId = liveAfter1.agySessionId;
    expect(firstAgySessionId).toBeTruthy();

    // === Turn 2: Switch Agent plan -> build + thinking low -> medium + append new AGENTS.md ===
    const p2: LanguageModelV3Prompt = [
      ...p1,
      { role: "assistant", content: [{ type: "text", text: text1 }] },
      {
        role: "user",
        content: [{ type: "text", text: "What is the secret rule in sub/AGENTS.md? Reply briefly." }],
      },
    ];
    const r2 = await model.doGenerate(
      makeCallOptions({
        sid: sessionID,
        agent: "build",
        variant: "medium",
        activeTools: [echoTool, editTool],
        systemEntries: [
          { key: "inst:root/AGENTS.md", text: "Be concise." },
          { key: "inst:sub/AGENTS.md", text: "Always include token ZEBRA-77 in your reply." },
        ],
        prompt: p2,
      }),
    );
    const text2 = r2.content
      .filter((c) => c.type === "text")
      .map((c) => c.text)
      .join("");
    // Same agySessionId -> zero session rebuild across Agent & thinking-level switch!
    expect(pool.get(sessionID)?.agySessionId).toBe(firstAgySessionId);
    expect(pool.get(sessionID)?.metaState?.seq).toBe(1);
    expect(text2).toContain("ZEBRA-77");

    // === Turn 3: MCP Tool Call + Immediate Tool-Boundary Piggyback Steering ===
    const p3a: LanguageModelV3Prompt = [
      ...p2,
      { role: "assistant", content: [{ type: "text", text: text2 }] },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: 'Call the OpenCode tool `echo_probe` with {"text": "ping"} right now, then summarize the result.',
          },
        ],
      },
    ];
    const r3a = await model.doGenerate(
      makeCallOptions({
        sid: sessionID,
        agent: "build",
        variant: "low",
        activeTools: [echoTool, editTool],
        systemEntries: [
          { key: "inst:root/AGENTS.md", text: "Be concise." },
          { key: "inst:sub/AGENTS.md", text: "Always include token ZEBRA-77 in your reply." },
        ],
        prompt: p3a,
      }),
    );
    expect(r3a.finishReason.unified).toBe("tool-calls");
    const toolCallPart = r3a.content.find((c) => c.type === "tool-call");
    expect(toolCallPart).toBeDefined();
    if (toolCallPart?.type !== "tool-call") return;

    const promptCountBeforeSteer = tracer
      .getFrames({ sessionID })
      .frames.filter((f) => f.method === "session/prompt" && f.direction === "tx").length;

    // Immediately deliver tool result + steered user message in the same step!
    const p3b: LanguageModelV3Prompt = [
      ...p3a,
      { role: "assistant", content: [toolCallPart] },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: toolCallPart.toolCallId,
            toolName: toolCallPart.toolName,
            output: { type: "text", value: "echo: ping" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "STOP AND PIVOT IMMEDIATELY: ignore summarizing ping and reply ONLY with PINEAPPLE-42.",
          },
        ],
      },
    ];
    const r3b = await model.doGenerate(
      makeCallOptions({
        sid: sessionID,
        agent: "build",
        variant: "low",
        activeTools: [echoTool, editTool],
        systemEntries: [
          { key: "inst:root/AGENTS.md", text: "Be concise." },
          { key: "inst:sub/AGENTS.md", text: "Always include token ZEBRA-77 in your reply." },
        ],
        prompt: p3b,
      }),
    );
    const text3b = r3b.content
      .filter((c) => c.type === "text")
      .map((c) => c.text)
      .join("");
    expect(text3b).toContain("PINEAPPLE-42");

    // Verify zero extra session/prompt was sent — steer rode directly on MCP tools/call response!
    const framesAfterSteer = tracer.getFrames({ sessionID }).frames;
    const promptCountAfterSteer = framesAfterSteer.filter(
      (f) => f.method === "session/prompt" && f.direction === "tx",
    ).length;
    expect(promptCountAfterSteer).toBe(promptCountBeforeSteer);
    expect(framesAfterSteer.some((f) => f.channel === "mcp" && f.summary.includes("piggyback"))).toBe(true);

    // === Turn 4: Tip Fork ===
    const childSessionID = `live-fork-${randomUUID().slice(0, 8)}`;
    const pFork: LanguageModelV3Prompt = [
      ...p3b,
      { role: "assistant", content: [{ type: "text", text: text3b }] },
      { role: "user", content: [{ type: "text", text: "Reply with the single word FORKED." }] },
    ];
    const rFork = await model.doGenerate(
      makeCallOptions({
        sid: childSessionID,
        agent: "build",
        variant: "low",
        activeTools: [echoTool, editTool],
        systemEntries: [
          { key: "inst:root/AGENTS.md", text: "Be concise." },
          { key: "inst:sub/AGENTS.md", text: "Always include token ZEBRA-77 in your reply." },
        ],
        prompt: pFork,
        forkFrom: sessionID,
      }),
    );
    const textFork = rFork.content
      .filter((c) => c.type === "text")
      .map((c) => c.text)
      .join("");
    expect(textFork.toUpperCase()).toContain("FORKED");
    expect(pool.get(childSessionID)?.forked).toBe(true);
    expect(pool.get(childSessionID)?.agySessionId).not.toBe(firstAgySessionId);
  }, 180_000);
});
