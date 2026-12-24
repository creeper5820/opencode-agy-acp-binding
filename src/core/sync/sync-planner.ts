import type { LanguageModelV3Message, LanguageModelV3Prompt } from "@ai-sdk/provider";
import { MAX_PROMPT_BYTES, PROVIDER_ID } from "../../shared/constants.js";
import type { AcpContentBlock, MetaStateSnapshot, PiggybackPayload, ToolImage } from "../../shared/types.js";
import {
  type ExtractedToolResult,
  extractToolResults,
  foldToolMedia,
  hashMessage,
  hasNonEmptyBlock,
  historyBlocks,
  isToolMediaMessage,
  renderCheckpoint,
  userBlocks,
} from "./hashing.js";

export type { ExtractedToolResult };

export interface SessionRecord {
  agySessionId: string;
  fingerprint: string;
  messageHashes: string[];
  interrupted: boolean;
  submittedHashes?: string[];
  pendingTurn?: boolean;
  deliveredCount?: number;
  metaState?: MetaStateSnapshot;
  updatedAt: number;
}

export interface RevertAnchor {
  agySessionId: string;
  fingerprint: string;
  messageHashes: string[];
  metaState?: MetaStateSnapshot;
  savedAt: number;
}

export type SyncDecision =
  | { kind: "fresh"; blocks: AcpContentBlock[] }
  | {
      kind: "continue";
      toolResults: ExtractedToolResult[];
      trailingUserBlocks: AcpContentBlock[];
      aborted?: boolean;
      abortedBlocks?: AcpContentBlock[];
    }
  | { kind: "catch-up"; blocks: AcpContentBlock[] }
  | {
      kind: "unrevert_resume";
      anchor: RevertAnchor;
      blocks: AcpContentBlock[];
    }
  | {
      kind: "compact_rebuild";
      blocks: AcpContentBlock[];
    }
  | {
      kind: "revert_rebuild";
      blocks: AcpContentBlock[];
    }
  | {
      kind: "cwd_rebuild";
      blocks: AcpContentBlock[];
    };

export type ForkDecision =
  | {
      kind: "tip_fork";
      sourceAgySessionId: string;
      inheritedMetaState?: MetaStateSnapshot;
      deltaBlocks: AcpContentBlock[];
    }
  | {
      kind: "mid_fork_rebuild";
      blocks: AcpContentBlock[];
    };

function isExactPrefix(hashes: readonly string[], msgs: readonly LanguageModelV3Message[]): boolean {
  if (hashes.length > msgs.length) return false;
  for (let i = 0; i < hashes.length; i++) {
    if (hashMessage(msgs[i]!) !== hashes[i]) return false;
  }
  return true;
}

/**
 * Heuristic distinguishing OpenCode compaction (message 0 replaced by summary checkpoint)
 * from user revert/edit (shorter or modified middle history).
 */
function looksLikeCompactionReplacement(
  record: SessionRecord,
  msgs: readonly LanguageModelV3Message[],
): boolean {
  if (msgs.length === 0) return false;
  const first = msgs[0]!;
  if (first.role === "user") {
    const text = first.content
      .filter((p) => p.type === "text")
      .map((p) => p.text)
      .join("\n");
    if (
      /##\s*(?:Objective|Goal|Summary)|<conversation-checkpoint>|compaction|summariz/i.test(text) &&
      record.messageHashes.length >= 2 &&
      hashMessage(first) !== record.messageHashes[0]
    ) {
      return true;
    }
  }
  return false;
}

export function canResumeRecord(
  record: SessionRecord | undefined,
  prompt: LanguageModelV3Prompt,
  fingerprint: string,
): boolean {
  if (!record || record.fingerprint !== fingerprint || record.messageHashes.length === 0) {
    return false;
  }
  const msgs = prompt.filter((m) => m.role !== "system");
  if (!isExactPrefix(record.messageHashes, msgs)) return false;

  if (record.interrupted) {
    const submitted = record.submittedHashes;
    if (!submitted || submitted.length === 0) return false;
    if (!isExactPrefix(submitted, msgs)) return false;
    if (msgs.length <= record.messageHashes.length) return false;
  } else if (record.pendingTurn) {
    if (typeof record.deliveredCount !== "number") return false;
    const startIdx = Math.min(record.deliveredCount, record.messageHashes.length);
    if (msgs.length <= startIdx) return false;
  }
  return true;
}

/**
 * Computes the exact synchronization strategy for the next OpenCode `doStream` call,
 * covering:
 * - Normal incremental continuation & tool-result delivery
 * - Immediate extraction of `trailingUserBlocks` (for tool-boundary piggybacking!)
 * - Compaction rebuild vs Revert rebuild vs Unrevert anchor recovery
 * - Interrupted / pending-turn crash recovery
 */
export function decideSync(
  record: SessionRecord | undefined,
  prompt: LanguageModelV3Prompt,
  fingerprint: string,
  opts?: {
    maxBytes?: number;
    recoverPendingTurn?: boolean;
    anchors?: readonly RevertAnchor[];
    providerId?: string;
  },
): SyncDecision {
  const maxBytes = opts?.maxBytes ?? MAX_PROMPT_BYTES;
  const providerId = opts?.providerId ?? PROVIDER_ID;
  const msgs = prompt.filter((m) => m.role !== "system");

  if (!record) {
    return { kind: "fresh", blocks: historyBlocks(msgs, maxBytes) };
  }

  if (record.fingerprint !== fingerprint) {
    return { kind: "cwd_rebuild", blocks: historyBlocks(msgs, maxBytes) };
  }

  if (!isExactPrefix(record.messageHashes, msgs)) {
    // Before rebuilding, check if an Unrevert anchor matches an exact prefix!
    const anchors = opts?.anchors ?? [];
    let bestAnchor: RevertAnchor | undefined;
    for (const anchor of anchors) {
      if (anchor.fingerprint !== fingerprint || anchor.messageHashes.length === 0) continue;
      if (!isExactPrefix(anchor.messageHashes, msgs)) continue;
      if (!bestAnchor || anchor.messageHashes.length > bestAnchor.messageHashes.length) {
        bestAnchor = anchor;
      }
    }
    if (bestAnchor) {
      const after = msgs.slice(bestAnchor.messageHashes.length);
      let start = 0;
      while (start < after.length && after[start]!.role === "assistant") start++;
      const tail = after.slice(start);
      const deltaBlocks = tail.every((m) => m.role === "user")
        ? tail.flatMap(userBlocks)
        : historyBlocks(tail, maxBytes);
      return { kind: "unrevert_resume", anchor: bestAnchor, blocks: deltaBlocks };
    }

    if (looksLikeCompactionReplacement(record, msgs)) {
      return { kind: "compact_rebuild", blocks: historyBlocks(msgs, maxBytes) };
    }
    return { kind: "revert_rebuild", blocks: historyBlocks(msgs, maxBytes) };
  }

  if (opts?.recoverPendingTurn && record.pendingTurn) {
    if (typeof record.deliveredCount !== "number") {
      return { kind: "revert_rebuild", blocks: historyBlocks(msgs, maxBytes) };
    }
    const startIdx = Math.min(record.deliveredCount, record.messageHashes.length);
    return { kind: "catch-up", blocks: historyBlocks(msgs.slice(startIdx), maxBytes) };
  }

  const afterPrefix = msgs.slice(record.messageHashes.length);
  if (record.interrupted) {
    return {
      kind: "catch-up",
      blocks: [{ type: "text", text: renderCheckpoint(afterPrefix, maxBytes) }],
    };
  }

  let start = 0;
  while (start < afterPrefix.length && afterPrefix[start]!.role === "assistant") start++;
  const tail = afterPrefix.slice(start);

  if (tail.length === 0) {
    return { kind: "continue", toolResults: [], trailingUserBlocks: [] };
  }

  if (tail.every((m) => m.role === "user")) {
    return { kind: "continue", toolResults: [], trailingUserBlocks: tail.flatMap(userBlocks) };
  }

  let toolEnd = 0;
  while (toolEnd < tail.length && tail[toolEnd]!.role === "tool") toolEnd++;
  if (toolEnd > 0) {
    const { results, aborted } = extractToolResults(tail.slice(0, toolEnd), providerId);
    let next = toolEnd;
    if (results.length > 0 && next < tail.length && isToolMediaMessage(tail[next]!)) {
      const last = results[results.length - 1]!;
      results[results.length - 1] = {
        ...last,
        outcome: foldToolMedia(last.outcome, tail[next]!),
      };
      next++;
    }
    const rest = tail.slice(next);
    if (rest.length === 0) {
      return {
        kind: "continue",
        toolResults: results,
        trailingUserBlocks: [],
        ...(aborted ? { aborted: true, abortedBlocks: historyBlocks(tail, maxBytes) } : {}),
      };
    }
    if (rest.every((m) => m.role === "user")) {
      return {
        kind: "continue",
        toolResults: results,
        trailingUserBlocks: rest.flatMap(userBlocks),
        ...(aborted ? { aborted: true, abortedBlocks: historyBlocks(tail, maxBytes) } : {}),
      };
    }
  }

  return { kind: "catch-up", blocks: historyBlocks(tail, maxBytes) };
}

/**
 * Decides whether a forked session (or compaction/generate side call) can use native
 * `session/fork` (Tip Fork) or must rebuild cleanly (Mid-History Fork).
 */
export function decideFork(
  parentRecord: SessionRecord | undefined,
  prompt: LanguageModelV3Prompt,
  fingerprint: string,
  maxBytes = MAX_PROMPT_BYTES,
): ForkDecision {
  const msgs = prompt.filter((m) => m.role !== "system");
  if (
    !parentRecord ||
    parentRecord.fingerprint !== fingerprint ||
    parentRecord.interrupted ||
    parentRecord.pendingTurn ||
    parentRecord.messageHashes.length === 0
  ) {
    return { kind: "mid_fork_rebuild", blocks: historyBlocks(msgs, maxBytes) };
  }

  if (!isExactPrefix(parentRecord.messageHashes, msgs)) {
    return { kind: "mid_fork_rebuild", blocks: historyBlocks(msgs, maxBytes) };
  }

  const afterPrefix = msgs.slice(parentRecord.messageHashes.length);
  let start = 0;
  while (start < afterPrefix.length && afterPrefix[start]!.role === "assistant") start++;
  const tail = afterPrefix.slice(start);
  if (tail.length === 0) {
    return { kind: "mid_fork_rebuild", blocks: historyBlocks(msgs, maxBytes) };
  }

  const deltaBlocks = tail.every((m) => m.role === "user")
    ? tail.flatMap(userBlocks)
    : historyBlocks(tail, maxBytes);
  if (!hasNonEmptyBlock(deltaBlocks)) {
    return { kind: "mid_fork_rebuild", blocks: historyBlocks(msgs, maxBytes) };
  }

  return {
    kind: "tip_fork",
    sourceAgySessionId: parentRecord.agySessionId,
    inheritedMetaState: parentRecord.metaState,
    deltaBlocks,
  };
}

/**
 * Formats mid-turn trailing user messages (steering / AGENTS.md / background results)
 * and/or an incremental `<opencode-meta-update>` block into a PiggybackPayload that
 * rides directly on the last actively parked MCP `tools/call` response.
 */
export function buildPiggybackPayload(opts: {
  metaBlock?: string;
  metaLabel?: string;
  trailingUserBlocks?: readonly AcpContentBlock[];
}): PiggybackPayload | undefined {
  const textBlocks: string[] = [];
  const images: ToolImage[] = [];
  const labels: string[] = [];

  if (opts.metaBlock) {
    textBlocks.push(opts.metaBlock);
    labels.push(opts.metaLabel ?? "meta-update");
  }

  const steerTexts: string[] = [];
  for (const block of opts.trailingUserBlocks ?? []) {
    if (block.type === "text" && block.text.trim()) {
      steerTexts.push(block.text);
    } else if (block.type === "image") {
      images.push({ data: block.data, mimeType: block.mimeType });
    } else if (block.type === "audio") {
      steerTexts.push(`[audio attached: ${block.mimeType}]`);
    }
  }

  if (steerTexts.length > 0 || images.length > 0) {
    const body = steerTexts.join("\n\n");
    textBlocks.push(
      [
        "<opencode-user-steer>",
        "[Delivered immediately after tool execution — act on this with full user-message priority before continuing previous work.]",
        body,
        "</opencode-user-steer>",
      ]
        .filter(Boolean)
        .join("\n"),
    );
    labels.push("user-steer");
  }

  if (textBlocks.length === 0 && images.length === 0) return undefined;
  return {
    textBlocks,
    ...(images.length > 0 ? { images } : {}),
    labels,
  };
}
