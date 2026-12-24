import { describe, expect, it } from "vitest";
import {
  buildBaseSystemPrompt,
  buildPostAutoCompactReaffirmBlock,
  computeMetaDiff,
  createInitialMetaState,
} from "../../src/core/meta/meta-appender.js";
import {
  extractSystemEntries,
  flagContextToolErrors,
  stripDuplicateSystemInstructions,
} from "../../src/core/meta/system-splitter.js";
import type { BridgeToolDef } from "../../src/shared/types.js";

const ALL_TOOLS: BridgeToolDef[] = [
  {
    name: "read",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
  {
    name: "edit",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
  {
    name: "shell",
    inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
  },
];

describe("meta & system splitter", () => {
  it("strips duplicate core/date and core/environment instructions without mutating inputs", () => {
    const input = [
      {
        text: "date\n\nenv\n\nagents",
        metadata: {
          experimental: {
            instructions: [
              { key: "core/date", text: "Today is Friday" },
              { key: "core/environment", text: "OS: linux" },
              { key: "project/AGENTS.md", text: "Follow clean architecture" },
            ],
          },
        },
      },
      { text: "You are in Plan mode." },
    ];

    const stripped = stripDuplicateSystemInstructions(input);
    expect(stripped).toHaveLength(2);
    expect(stripped[0]!.text).toBe("Follow clean architecture");
    expect((input[0]!.metadata!.experimental as any).instructions).toHaveLength(3);

    const entries = extractSystemEntries(input);
    expect(entries).toEqual([
      { key: "inst:project/AGENTS.md", text: "Follow clean architecture" },
      { key: "sys:0", text: "You are in Plan mode." },
    ]);
  });

  it("builds a byte-stable base system prompt regardless of tool ordering", () => {
    const a = buildBaseSystemPrompt({
      initialAgent: "plan",
      initialEntries: [{ key: "sys:0", text: "Core rules" }],
      registeredTools: ALL_TOOLS,
      activeToolNames: ["read"],
    });
    const b = buildBaseSystemPrompt({
      initialAgent: "plan",
      initialEntries: [{ key: "sys:0", text: "Core rules" }],
      registeredTools: [...ALL_TOOLS].reverse(),
      activeToolNames: ["read"],
    });
    expect(a).toBe(b);
    expect(a).toContain("<opencode-meta-update>");
    expect(a).toContain("<opencode-user-steer>");
    expect(a).toContain("NEVER format file references as `[name](file:///...)`");
  });

  it("produces zero diff when unchanged and minimal append XML on agent switch or new AGENTS.md", () => {
    const initialEntries = [
      { key: "inst:root/AGENTS.md", text: "Root instructions" },
      { key: "sys:0", text: "Plan mode instructions" },
    ];
    const state0 = createInitialMetaState({
      agent: "plan",
      activeTools: ["read"],
      registeredTools: ["read", "edit", "shell"],
      entries: initialEntries,
    });

    // Unchanged -> zero tokens emitted
    const same = computeMetaDiff(state0, {
      agent: "plan",
      activeTools: ["read"],
      entries: initialEntries,
    });
    expect(same.changed).toBe(false);
    expect(same.renderedBlock).toBeUndefined();

    // Switch Plan -> Build + discover subdirectory AGENTS.md + hot-register new tool
    const newTool: BridgeToolDef = {
      name: "websearch",
      inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    };
    const diff1 = computeMetaDiff(state0, {
      agent: "build",
      activeTools: ["read", "edit", "shell", "websearch"],
      newRegisteredTools: [newTool],
      entries: [
        { key: "inst:root/AGENTS.md", text: "Root instructions" }, // unchanged -> NOT re-sent!
        { key: "sys:0", text: "Build mode instructions" },
        { key: "inst:sub/AGENTS.md", text: "Subdirectory rules" },
      ],
    });

    expect(diff1.changed).toBe(true);
    expect(diff1.seq).toBe(1);
    expect(diff1.agentChanged).toEqual({ from: "plan", to: "build" });
    expect(diff1.addedTools).toEqual(["edit", "shell", "websearch"]);
    expect(diff1.renderedBlock).toContain('<agent-mode from="plan" to="build" />');
    expect(diff1.renderedBlock).toContain("<registered-tools-added>");
    expect(diff1.renderedBlock).toContain("websearch(query: string)");
    expect(diff1.renderedBlock).toContain('key="inst:sub/AGENTS.md"');
    expect(diff1.renderedBlock).not.toContain("Root instructions");

    // Post-auto-compact reaffirmation re-states current mode
    const reaffirm = buildPostAutoCompactReaffirmBlock(diff1.nextState, [
      { key: "inst:root/AGENTS.md", text: "Root instructions" },
    ]);
    expect(reaffirm).toContain('reason="post-agy-auto-compact"');
    expect(reaffirm).toContain('current="build"');
  });

  it("flags tool errors and aborts inside context messages", () => {
    const msgs = [
      {
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: "1", output: { type: "error-text", value: "boom" } },
          {
            type: "tool-result",
            toolCallId: "2",
            aborted: true,
            output: { type: "text", value: "Cancelled" },
          },
        ],
      },
    ];
    const flagged = flagContextToolErrors(msgs, "test-prov");
    expect(flagged[0].content[0].providerMetadata["test-prov"].toolError).toBe(true);
    expect(flagged[0].content[1].providerMetadata["test-prov"].toolAborted).toBe(true);
  });
});
