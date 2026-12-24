import { afterEach, describe, expect, it } from "vitest";
import { McpBridge, type McpWireEvent } from "../../src/bridge/mcp-server.js";
import { PendingTools } from "../../src/bridge/pending-tools.js";
import { decidePermission } from "../../src/bridge/permission.js";
import { BRIDGE_SERVER_NAME, BRIDGE_TOOL_NAME } from "../../src/shared/constants.js";
import type { BridgeToolDef } from "../../src/shared/types.js";

const bridges: McpBridge[] = [];

afterEach(async () => {
  while (bridges.length > 0) {
    await bridges.pop()!.close();
  }
});

async function mcpPost(bridge: McpBridge, body: unknown, sessionId?: string) {
  const res = await fetch(bridge.url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bridge.token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
    },
    body: JSON.stringify(body),
  });
  const sid = res.headers.get("mcp-session-id") ?? sessionId;
  const json = (await res.json()) as any;
  return { status: res.status, sessionId: sid, json };
}

describe("MCP bridge: full registry, hot-register, mode gating, piggyback, permissions", () => {
  it("registers all tools, gates by agent mode in place, hot-registers new tools, and delivers piggyback content", async () => {
    const wireEvents: McpWireEvent[] = [];
    const pending = new PendingTools({ softTimeoutMs: 5_000 });
    const tools: BridgeToolDef[] = [
      {
        name: "read",
        inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
      {
        name: "edit",
        inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
    ];

    const bridge = await McpBridge.start({
      tools,
      activeTools: new Set(["read"]), // Plan mode: edit registered but gated!
      agentMode: "plan",
      pending,
      onWire: (e) => wireEvents.push(e),
    });
    bridges.push(bridge);

    // Initialize MCP session
    const init = await mcpPost(bridge, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test", version: "0.1.0" },
      },
    });
    expect(init.status).toBe(200);
    const sid = init.sessionId!;

    // tools/list returns ALL registered tools (full registry)
    const listed = await mcpPost(bridge, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, sid);
    expect(listed.json.result.tools.map((t: any) => t.name)).toEqual(["edit", "read"]);

    // Calling "edit" in plan mode is cleanly gated without crashing session
    pending.expect({ callId: "c1", toolName: "edit", input: { path: "a.ts" } });
    const gated = await mcpPost(
      bridge,
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "edit", arguments: { path: "a.ts" } } },
      sid,
    );
    expect(gated.json.result.isError).toBe(true);
    expect(gated.json.result.content[0].text).toContain('agent mode "plan"');

    // Switch to build mode + hot-register "shell" on the SAME bridge!
    const added = bridge.registerTools([
      ...tools,
      {
        name: "shell",
        inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
      },
    ]);
    expect(added.map((t) => t.name)).toEqual(["shell"]);
    bridge.setActiveTools(new Set(["read", "edit", "shell"]), "build");

    // Now call "shell" and resolve it WITH a piggybacked steer + meta update!
    pending.expect({ callId: "c2", toolName: "shell", input: { command: "pwd" } });
    const callPromise = mcpPost(
      bridge,
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "shell", arguments: { command: "pwd" } },
      },
      sid,
    );

    // Wait briefly for claim then resolve with piggyback
    await new Promise((r) => setTimeout(r, 20));
    expect(pending.hasActive("c2")).toBe(true);
    pending.resolve("c2", {
      text: "/workspace",
      piggyback: {
        textBlocks: ["<opencode-user-steer>\nStop and reply PONG\n</opencode-user-steer>"],
        labels: ["user-steer"],
      },
    });

    const resp = await callPromise;
    expect(resp.json.result.isError).toBeUndefined();
    expect(resp.json.result.content).toEqual([
      { type: "text", text: "/workspace" },
      { type: "text", text: "<opencode-user-steer>\nStop and reply PONG\n</opencode-user-steer>" },
    ]);
    expect(wireEvents.some((e) => e.summary.includes("piggyback(user-steer)"))).toBe(true);
  });

  it("allows only own bridge call_mcp_tool and rejects agy builtins & foreign MCP servers", () => {
    const options = [
      { optionId: "allow", kind: "allow_once" },
      { optionId: "reject", kind: "reject_once" },
    ];

    const ok = decidePermission({
      toolCall: {
        toolCallId: "1",
        name: BRIDGE_TOOL_NAME,
        rawInput: { ServerName: BRIDGE_SERVER_NAME, ToolName: "read", Arguments: { path: "a.ts" } },
      },
      options,
    });
    expect(ok.allowed).toBe(true);
    expect(ok.response).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });

    const builtin = decidePermission({
      toolCall: { toolCallId: "2", name: "read_file", rawInput: { path: "a.ts" } },
      options,
    });
    expect(builtin.allowed).toBe(false);
    expect(builtin.response).toEqual({ outcome: { outcome: "selected", optionId: "reject" } });

    const foreign = decidePermission({
      toolCall: {
        toolCallId: "3",
        name: BRIDGE_TOOL_NAME,
        rawInput: { ServerName: "other_mcp", ToolName: "foo", Arguments: {} },
      },
      options,
    });
    expect(foreign.allowed).toBe(false);

    const sideDenied = decidePermission(
      {
        toolCall: {
          toolCallId: "4",
          name: BRIDGE_TOOL_NAME,
          rawInput: { ServerName: BRIDGE_SERVER_NAME, ToolName: "read", Arguments: {} },
        },
        options,
      },
      { sideCall: true },
    );
    expect(sideDenied.allowed).toBe(false);
  });
});
