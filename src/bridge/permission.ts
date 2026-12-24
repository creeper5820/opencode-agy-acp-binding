import { ALLOWED_BUILTINS, BRIDGE_SERVER_NAME, BRIDGE_TOOL_NAME } from "../shared/constants.js";
import type {
  AcpPermissionRequest,
  AcpPermissionResponse,
  AcpToolCall,
  BridgeCall,
} from "../shared/types.js";

const TOOL_SUMMARY_KEY = "toolSummary";
const ALLOW_KINDS = ["allow_once", "allow_always"];
const REJECT_KINDS = ["reject_once", "reject_always"];

export type ToolCallClass =
  | { kind: "bridge"; call: BridgeCall }
  | { kind: "builtin"; toolName: string }
  | { kind: "foreign-mcp"; serverName: string; toolName: string }
  | { kind: "violation"; toolName: string };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function stripToolSummary(input: unknown): Record<string, unknown> {
  if (!isRecord(input)) return {};
  if (TOOL_SUMMARY_KEY in input) {
    const { [TOOL_SUMMARY_KEY]: _omitted, ...rest } = input;
    return rest;
  }
  return input;
}

export function classifyToolCall(tc: AcpToolCall): ToolCallClass {
  const name = tc.name;
  if (name === BRIDGE_TOOL_NAME) {
    const raw = isRecord(tc.rawInput) ? tc.rawInput : {};
    const serverName = raw.ServerName;
    const toolName = raw.ToolName;
    if (typeof serverName !== "string" || typeof toolName !== "string") {
      return { kind: "violation", toolName: name };
    }
    if (serverName === BRIDGE_SERVER_NAME) {
      const args = raw.Arguments === undefined ? {} : stripToolSummary(raw.Arguments);
      return { kind: "bridge", call: { callId: tc.toolCallId, toolName, input: args } };
    }
    return { kind: "foreign-mcp", serverName, toolName };
  }
  if (name !== undefined && ALLOWED_BUILTINS.has(name)) {
    return { kind: "builtin", toolName: name };
  }
  return { kind: "violation", toolName: name ?? "" };
}

/**
 * Allows only `call_mcp_tool` targeting our own MCP bridge and rejects
 * everything else (including `agy`'s built-in file/shell tools and third-party MCPs).
 */
export function decidePermission(
  req: AcpPermissionRequest,
  opts?: { sideCall?: boolean },
): {
  response: AcpPermissionResponse;
  allowed: boolean;
  classification: ToolCallClass;
} {
  const classification = classifyToolCall(req.toolCall ?? { toolCallId: "" });
  const allowed = !opts?.sideCall && classification.kind === "bridge";
  const options = req.options ?? [];
  for (const kind of allowed ? ALLOW_KINDS : REJECT_KINDS) {
    const option = options.find((o) => o.kind === kind);
    if (option) {
      return {
        response: { outcome: { outcome: "selected", optionId: option.optionId } },
        allowed,
        classification,
      };
    }
  }
  return {
    response: { outcome: { outcome: "cancelled" } },
    allowed: false,
    classification,
  };
}
