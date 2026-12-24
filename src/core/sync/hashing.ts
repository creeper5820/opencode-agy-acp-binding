import { createHash } from "node:crypto";
import type {
  LanguageModelV3FilePart,
  LanguageModelV3Message,
  LanguageModelV3Prompt,
  LanguageModelV3ToolResultOutput,
} from "@ai-sdk/provider";
import { MAX_PROMPT_BYTES, PROVIDER_ID } from "../../shared/constants.js";
import type { AcpContentBlock, ToolImage, ToolOutcome } from "../../shared/types.js";

const CHECKPOINT_OPEN = "<conversation-checkpoint>\n";
const CHECKPOINT_CLOSE = "\n</conversation-checkpoint>";
const ENTRY_SEP = "\n\n";
const CHECKPOINT_WRAPPER_BYTES = Buffer.byteLength(CHECKPOINT_OPEN + CHECKPOINT_CLOSE, "utf8");
const TOOL_OUTPUT_TIERS = [16_384, 4_096, 1_024, 256];

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function byteLen(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function canonicalJson(value: unknown): string {
  if (value === null || value === undefined || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (value instanceof URL) return JSON.stringify(value.toString());
  if (value instanceof Uint8Array) {
    return JSON.stringify(`bytes:${sha256Hex(Buffer.from(value).toString("base64"))}`);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys
    .filter((k) => rec[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`)
    .join(",")}}`;
}

function normalizePartForHash(part: any): unknown {
  if (!part || typeof part !== "object") return part;
  switch (part.type) {
    case "text":
      return { type: "text", text: part.text };
    case "reasoning":
      return null; // ignore ephemeral reasoning in history hashes
    case "tool-call":
      return {
        type: "tool-call",
        toolCallId: part.toolCallId,
        toolName: part.toolName,
        input: part.input,
      };
    case "tool-result":
      return {
        type: "tool-result",
        toolCallId: part.toolCallId,
        toolName: part.toolName,
        output: part.output,
      };
    case "file":
      return {
        type: "file",
        mediaType: part.mediaType,
        filename: part.filename,
        data:
          part.data instanceof URL
            ? part.data.toString()
            : typeof part.data === "string"
              ? sha256Hex(part.data)
              : part.data instanceof Uint8Array
                ? sha256Hex(Buffer.from(part.data).toString("base64"))
                : String(part.data),
      };
    default:
      return part;
  }
}

export function hashMessage(msg: LanguageModelV3Message): string {
  if (typeof msg.content === "string") {
    return sha256Hex(canonicalJson({ role: msg.role, content: msg.content }));
  }
  const normalized: unknown[] = [];
  let pendingText = "";
  const flushText = () => {
    if (pendingText) {
      normalized.push({ type: "text", text: pendingText });
      pendingText = "";
    }
  };
  for (const part of msg.content) {
    if (part.type === "text") {
      pendingText += part.text;
      continue;
    }
    const norm = normalizePartForHash(part);
    if (norm === null) continue;
    flushText();
    normalized.push(norm);
  }
  flushText();
  return sha256Hex(canonicalJson({ role: msg.role, content: normalized }));
}

export function hashPromptMessages(prompt: LanguageModelV3Prompt): string[] {
  return prompt.filter((m) => m.role !== "system").map(hashMessage);
}

function base64Of(data: string | Uint8Array): string {
  if (typeof data === "string") return data;
  return Buffer.from(data).toString("base64");
}

function fileNote(part: LanguageModelV3FilePart): string {
  const name = part.filename ? ` ${part.filename}` : "";
  return `[file${name}: ${part.mediaType}]`;
}

export function userBlocks(msg: LanguageModelV3Message): AcpContentBlock[] {
  if (msg.role !== "user") return [];
  const blocks: AcpContentBlock[] = [];
  for (const part of msg.content) {
    if (part.type === "text") {
      if (part.text.length > 0) blocks.push({ type: "text", text: part.text });
    } else if (part.type === "file") {
      const mediaType = part.mediaType ?? "";
      if (part.data instanceof URL) {
        const label = mediaType.startsWith("image/")
          ? "image"
          : mediaType.startsWith("audio/")
            ? "audio"
            : "file";
        blocks.push({ type: "text", text: `[${label} url: ${part.data.toString()}]` });
      } else if (mediaType.startsWith("image/")) {
        blocks.push({ type: "image", data: base64Of(part.data), mimeType: mediaType });
      } else if (mediaType.startsWith("audio/")) {
        blocks.push({ type: "audio", data: base64Of(part.data), mimeType: mediaType });
      } else {
        blocks.push({ type: "text", text: fileNote(part) });
      }
    }
  }
  return blocks;
}

export const TOOL_MEDIA_PREFIX = "Attached media from tool result:";

export function isToolMediaMessage(msg: LanguageModelV3Message): boolean {
  if (msg.role !== "user" || msg.content.length < 2) return false;
  const first = msg.content[0];
  if (first?.type !== "text" || first.text !== TOOL_MEDIA_PREFIX) return false;
  return msg.content.slice(1).every((p) => p.type === "file");
}

export function trailingUserStartIndex(prompt: LanguageModelV3Prompt): number | undefined {
  const msgs = prompt.filter((m) => m.role !== "system");
  let i = msgs.length;
  while (i > 0 && msgs[i - 1]!.role === "user" && !isToolMediaMessage(msgs[i - 1]!)) {
    i--;
  }
  return i < msgs.length ? i : undefined;
}

export function foldToolMedia(outcome: ToolOutcome, mediaMsg: LanguageModelV3Message): ToolOutcome {
  if (mediaMsg.role !== "user") return outcome;
  const extraText: string[] = [];
  const extraImages: ToolImage[] = [];
  for (const part of mediaMsg.content.slice(1)) {
    if (part.type !== "file") continue;
    const mediaType = part.mediaType ?? "";
    if (part.data instanceof URL) {
      const label = mediaType.startsWith("image/")
        ? "image"
        : mediaType.startsWith("audio/")
          ? "audio"
          : "file";
      extraText.push(`[${label} url: ${part.data.toString()}]`);
    } else if (mediaType.startsWith("image/")) {
      extraImages.push({ data: base64Of(part.data), mimeType: mediaType });
    } else {
      extraText.push(fileNote(part));
    }
  }
  const text =
    extraText.length === 0
      ? outcome.text
      : outcome.text
        ? `${outcome.text}\n${extraText.join("\n")}`
        : extraText.join("\n");
  const images = extraImages.length > 0 ? [...(outcome.images ?? []), ...extraImages] : outcome.images;
  return {
    text,
    ...(outcome.isError ? { isError: true } : {}),
    ...(images && images.length > 0 ? { images } : {}),
  };
}

export function toToolOutcome(output: LanguageModelV3ToolResultOutput, failedFlag = false): ToolOutcome {
  switch (output.type) {
    case "text":
      return { text: output.value, ...(failedFlag ? { isError: true } : {}) };
    case "json":
      return { text: JSON.stringify(output.value), ...(failedFlag ? { isError: true } : {}) };
    case "error-text":
      return { text: output.value, isError: true };
    case "error-json":
      return { text: JSON.stringify(output.value), isError: true };
    case "execution-denied":
      return { text: output.reason ?? "Tool execution denied by user", isError: true };
    case "content": {
      const texts: string[] = [];
      const images: ToolImage[] = [];
      for (const item of output.value) {
        if (item.type === "text") {
          texts.push(item.text);
        } else if (
          (item.type === "image-data" || item.type === "file-data") &&
          item.mediaType.startsWith("image/")
        ) {
          images.push({ data: item.data, mimeType: item.mediaType });
        } else if (item.type === "image-url" || item.type === "file-url") {
          texts.push(`[attachment url: ${item.url}]`);
        } else {
          texts.push(`[attachment: ${item.type}]`);
        }
      }
      return {
        text: texts.join("\n"),
        ...(failedFlag ? { isError: true } : {}),
        ...(images.length > 0 ? { images } : {}),
      };
    }
  }
}

export interface ExtractedToolResult {
  toolCallId: string;
  toolName: string;
  outcome: ToolOutcome;
}

export function extractToolResults(
  msgs: readonly LanguageModelV3Message[],
  providerId = PROVIDER_ID,
): { results: ExtractedToolResult[]; aborted: boolean } {
  const results: ExtractedToolResult[] = [];
  let aborted = false;
  for (const msg of msgs) {
    if (msg.role !== "tool") continue;
    for (const part of msg.content) {
      if (part.type !== "tool-result") continue;
      const meta = (part.providerOptions as Record<string, any> | undefined)?.[providerId] as
        | { toolError?: boolean; toolAborted?: boolean }
        | undefined;
      if (meta?.toolAborted === true) aborted = true;
      results.push({
        toolCallId: part.toolCallId,
        toolName: part.toolName,
        outcome: toToolOutcome(part.output, meta?.toolError === true),
      });
    }
  }
  return { results, aborted };
}

interface CheckpointEntry {
  kind: "user" | "assistant" | "tool";
  header: string;
  body: string;
  rawBytes: number;
}

function sliceHeadUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (byteLen(text) <= maxBytes) return text;
  const buf = Buffer.from(text, "utf8");
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

function truncateHeadTail(text: string, maxBytes: number): string {
  if (byteLen(text) <= maxBytes) return text;
  const marker = "\n...[truncated]...\n";
  const markerBytes = byteLen(marker);
  if (maxBytes <= markerBytes + 16) return sliceHeadUtf8(text, maxBytes);
  const half = Math.floor((maxBytes - markerBytes) / 2);
  const head = sliceHeadUtf8(text, half);
  const tailBuf = Buffer.from(text, "utf8");
  let tailStart = Math.max(0, tailBuf.length - half);
  while (tailStart < tailBuf.length && (tailBuf[tailStart]! & 0xc0) === 0x80) tailStart++;
  const tail = tailBuf.subarray(tailStart).toString("utf8");
  return `${head}${marker}${tail}`;
}

function toCheckpointEntries(msgs: readonly LanguageModelV3Message[]): CheckpointEntry[] {
  const entries: CheckpointEntry[] = [];
  for (const msg of msgs) {
    if (msg.role === "user") {
      const parts: string[] = [];
      for (const p of msg.content) {
        if (p.type === "text") parts.push(p.text);
        else if (p.type === "file") parts.push(fileNote(p));
      }
      const body = parts.join("\n").trim();
      if (body) {
        if (isToolMediaMessage(msg)) {
          entries.push({ kind: "tool", header: "[tool]", body, rawBytes: byteLen(body) });
        } else {
          entries.push({ kind: "user", header: "[user]", body, rawBytes: byteLen(body) });
        }
      }
    } else if (msg.role === "assistant") {
      const parts: string[] = [];
      for (const p of msg.content) {
        if (p.type === "text" && p.text.trim()) parts.push(p.text);
        else if (p.type === "tool-call") {
          parts.push(`[tool-call:${p.toolName} id=${p.toolCallId}] ${JSON.stringify(p.input)}`);
        }
      }
      const body = parts.join("\n").trim();
      if (body) {
        entries.push({ kind: "assistant", header: "[assistant]", body, rawBytes: byteLen(body) });
      }
    } else if (msg.role === "tool") {
      for (const p of msg.content) {
        if (p.type !== "tool-result") continue;
        const outcome = toToolOutcome(p.output);
        const body = outcome.text;
        entries.push({
          kind: "tool",
          header: `[tool:${p.toolName} id=${p.toolCallId}${outcome.isError ? " error" : ""}]`,
          body,
          rawBytes: byteLen(body),
        });
      }
    }
  }
  return entries;
}

function renderEntry(e: CheckpointEntry): string {
  return `${e.header}\n${e.body}`;
}

export function renderCheckpoint(
  msgs: readonly LanguageModelV3Message[],
  maxBytes = MAX_PROMPT_BYTES,
): string {
  const entries = toCheckpointEntries(msgs);
  const rendered = entries.map(renderEntry);
  const sepBytes = byteLen(ENTRY_SEP);
  let total = rendered.reduce((sum, r) => sum + byteLen(r), 0) + Math.max(0, rendered.length - 1) * sepBytes;
  const bodyBudget = maxBytes - CHECKPOINT_WRAPPER_BYTES;

  if (bodyBudget <= 0) {
    return sliceHeadUtf8(`${CHECKPOINT_OPEN}${rendered.join(ENTRY_SEP)}${CHECKPOINT_CLOSE}`, maxBytes);
  }
  if (total <= bodyBudget) {
    return `${CHECKPOINT_OPEN}${rendered.join(ENTRY_SEP)}${CHECKPOINT_CLOSE}`;
  }

  for (const cap of TOOL_OUTPUT_TIERS) {
    for (let i = 0; i < entries.length && total > bodyBudget; i++) {
      const e = entries[i]!;
      if (e.kind !== "tool" || byteLen(e.body) <= cap) continue;
      const oldBytes = byteLen(rendered[i]!);
      e.body = truncateHeadTail(e.body, cap);
      rendered[i] = renderEntry(e);
      total += byteLen(rendered[i]!) - oldBytes;
    }
  }

  for (let i = 0; i < entries.length && total > bodyBudget; i++) {
    const e = entries[i]!;
    if (e.kind !== "tool") continue;
    const stub = `[tool output omitted: ${e.rawBytes} bytes]`;
    if (byteLen(stub) < byteLen(e.body)) {
      const oldBytes = byteLen(rendered[i]!);
      e.body = stub;
      rendered[i] = renderEntry(e);
      total += byteLen(rendered[i]!) - oldBytes;
    }
  }

  if (total <= bodyBudget) {
    return `${CHECKPOINT_OPEN}${rendered.join(ENTRY_SEP)}${CHECKPOINT_CLOSE}`;
  }

  // Keep head + newest tail within budget
  const head = rendered.slice(0, 1);
  let used = head.reduce((s, r) => s + byteLen(r), 0);
  const tail: string[] = [];
  for (let i = rendered.length - 1; i >= 1; i--) {
    const item = rendered[i]!;
    const itemBytes = byteLen(item) + sepBytes;
    const omittedCount = i - 1;
    const marker = omittedCount > 0 ? `[... ${omittedCount} earlier messages omitted ...]` : "";
    const markerBytes = marker ? byteLen(marker) + sepBytes : 0;
    if (used + markerBytes + itemBytes > bodyBudget) break;
    tail.push(item);
    used += itemBytes;
  }
  tail.reverse();
  const dropped = rendered.length - head.length - tail.length;
  const finalParts =
    dropped > 0 ? [...head, `[... ${dropped} earlier messages omitted ...]`, ...tail] : [...head, ...tail];
  const joined = finalParts.join(ENTRY_SEP);
  return `${CHECKPOINT_OPEN}${sliceHeadUtf8(joined, bodyBudget)}${CHECKPOINT_CLOSE}`;
}

export function historyBlocks(
  msgs: readonly LanguageModelV3Message[],
  maxBytes = MAX_PROMPT_BYTES,
): AcpContentBlock[] {
  if (msgs.length === 0) return [];
  if (msgs.length === 1 && msgs[0]!.role === "user") {
    return userBlocks(msgs[0]!);
  }
  const last = msgs.at(-1)!;
  if (last.role === "user") {
    const trailing = userBlocks(last);
    const trailingBytes = trailing.reduce((s, b) => s + (b.type === "text" ? byteLen(b.text) : 0), 0);
    const checkpointBudget = maxBytes - trailingBytes - byteLen(ENTRY_SEP);
    if (checkpointBudget < CHECKPOINT_WRAPPER_BYTES + 64) {
      return trailing;
    }
    return [{ type: "text", text: renderCheckpoint(msgs.slice(0, -1), checkpointBudget) }, ...trailing];
  }
  return [{ type: "text", text: renderCheckpoint(msgs, maxBytes) }];
}

export function hasNonEmptyBlock(blocks: readonly AcpContentBlock[]): boolean {
  return blocks.some((b) => b.type !== "text" || b.text.trim().length > 0);
}
