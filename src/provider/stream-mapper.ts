import type { LanguageModelV3FinishReason, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { classifyToolCall, type ToolCallClass } from "../bridge/permission.js";
import type { AcpSessionUpdate, AcpToolCall, BridgeCall, PromptResult } from "../shared/types.js";

const AGY_RETRY_LINE =
  /^\s*⚠ API error \(attempt \d+\): (?:RESOURCE_EXHAUSTED|UNAVAILABLE|INTERNAL|DEADLINE_EXCEEDED|OVERLOADED|[^\n]*\bcode (?:429|500|502|503|504)\b)[^\n]*\s*$/;
const AGY_RATE_LIMIT_LINE =
  /^\s*⚠ ((?:RESOURCE_EXHAUSTED \(code 429\)|NON_RETRYABLE_QUOTA_EXCEEDED|(?:5-hour (?:third-party )?)?[Uu]sage limit reached|(?:(?:[Tt]hird-party|[Ii]ndividual) )?[Qq]uota reached)[^\n]*?)\s*$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function inputJson(tc: AcpToolCall, cls: ToolCallClass): string {
  if (cls.kind === "foreign-mcp" && isRecord(tc.rawInput) && tc.rawInput.Arguments !== undefined) {
    return JSON.stringify(tc.rawInput.Arguments);
  }
  return JSON.stringify(tc.rawInput ?? {});
}

function resultText(tc: AcpToolCall): string {
  const text = tc.content?.[0]?.content?.text;
  if (typeof text === "string") return text;
  if (typeof tc.rawOutput === "string") return tc.rawOutput;
  if (tc.rawOutput !== undefined && tc.rawOutput !== null) return JSON.stringify(tc.rawOutput);
  return "";
}

function cancelledCallText(toolName: string): string {
  return `agy cancelled ${toolName} because another call in the same step was denied or failed. Retry it; to read a file, use the OpenCode read tool.`;
}

export interface StreamMapOutcome {
  parts: LanguageModelV3StreamPart[];
  bridgeCall?: BridgeCall;
  violation?: { toolName: string };
}

export class StreamMapper {
  private readonly idPrefix: string;
  private open?: { kind: "text" | "reasoning"; id: string };
  private counter = 0;
  private readonly seen = new Set<string>();
  private readonly providerCalls = new Map<string, string>();
  rateLimit?: string;
  failedCalls: string[] = [];

  constructor(idPrefix = "") {
    this.idPrefix = idPrefix;
  }

  map(update: AcpSessionUpdate): StreamMapOutcome {
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const content = (update as { content?: { type?: string; text?: string } }).content;
        const text = content?.type === "text" ? content.text : undefined;
        if (text !== undefined && AGY_RETRY_LINE.test(text)) return { parts: [] };
        const final = text === undefined ? null : AGY_RATE_LIMIT_LINE.exec(text);
        if (final) {
          this.rateLimit = final[1];
          return { parts: [] };
        }
        return { parts: this.chunk("text", content) };
      }
      case "agent_thought_chunk": {
        const content = (update as { content?: { type?: string; text?: string } }).content;
        return { parts: this.chunk("reasoning", content) };
      }
      case "tool_call":
        return this.toolCall(update as AcpToolCall);
      case "tool_call_update":
        return { parts: this.toolUpdate(update as AcpToolCall) };
      default:
        return { parts: [] };
    }
  }

  flush(): LanguageModelV3StreamPart[] {
    return this.close();
  }

  finish(): LanguageModelV3StreamPart[] {
    const parts = this.close();
    for (const [toolCallId, toolName] of this.providerCalls) {
      this.failedCalls.push(toolName);
      parts.push({
        type: "tool-result",
        toolCallId,
        toolName,
        result: `agy did not report a result for ${toolName}`,
        isError: true,
      });
    }
    this.providerCalls.clear();
    return parts;
  }

  private close(): LanguageModelV3StreamPart[] {
    const open = this.open;
    if (!open) return [];
    this.open = undefined;
    return [
      open.kind === "text" ? { type: "text-end", id: open.id } : { type: "reasoning-end", id: open.id },
    ];
  }

  private chunk(
    kind: "text" | "reasoning",
    content?: { type?: string; text?: string },
  ): LanguageModelV3StreamPart[] {
    if (content?.type !== "text" || !content.text) return [];
    if (kind === "text") this.failedCalls = [];
    const parts: LanguageModelV3StreamPart[] = [];
    if (this.open?.kind !== kind) {
      parts.push(...this.close());
      const id = `${this.idPrefix}${kind}-${this.counter++}`;
      this.open = { kind, id };
      parts.push(kind === "text" ? { type: "text-start", id } : { type: "reasoning-start", id });
    }
    parts.push(
      kind === "text"
        ? { type: "text-delta", id: this.open.id, delta: content.text }
        : { type: "reasoning-delta", id: this.open.id, delta: content.text },
    );
    return parts;
  }

  private toolCall(tc: AcpToolCall): StreamMapOutcome {
    if (this.seen.has(tc.toolCallId)) return { parts: [] };
    this.seen.add(tc.toolCallId);
    const cls = classifyToolCall(tc);
    const parts = this.close();
    switch (cls.kind) {
      case "violation":
        return { parts, violation: { toolName: cls.toolName } };
      case "bridge":
        parts.push({
          type: "tool-call",
          toolCallId: tc.toolCallId,
          toolName: cls.call.toolName,
          input: JSON.stringify(cls.call.input),
        });
        return { parts, bridgeCall: cls.call };
      default: {
        const toolName = cls.kind === "builtin" ? cls.toolName : `${cls.serverName}/${cls.toolName}`;
        this.providerCalls.set(tc.toolCallId, toolName);
        parts.push({
          type: "tool-call",
          toolCallId: tc.toolCallId,
          toolName,
          input: inputJson(tc, cls),
          providerExecuted: true,
        });
        parts.push(...this.toolUpdate(tc));
        return { parts };
      }
    }
  }

  private toolUpdate(tc: AcpToolCall): LanguageModelV3StreamPart[] {
    const toolName = this.providerCalls.get(tc.toolCallId);
    if (toolName === undefined) return [];
    if (tc.status !== "completed" && tc.status !== "failed") return [];
    this.providerCalls.delete(tc.toolCallId);
    const parts = this.close();
    const failed = tc.status === "failed";
    if (failed) this.failedCalls.push(toolName);
    const text = resultText(tc);
    parts.push({
      type: "tool-result",
      toolCallId: tc.toolCallId,
      toolName,
      result: failed && text === "" ? cancelledCallText(toolName) : text,
      ...(failed ? { isError: true } : {}),
    });
    return parts;
  }
}

export function mapStopReason(r: PromptResult["stopReason"]): LanguageModelV3FinishReason {
  switch (r) {
    case "end_turn":
      return { unified: "stop", raw: r };
    case "max_tokens":
    case "max_turn_requests":
      return { unified: "length", raw: r };
    case "refusal":
      return { unified: "content-filter", raw: r };
    default:
      return { unified: "other", raw: r };
  }
}
