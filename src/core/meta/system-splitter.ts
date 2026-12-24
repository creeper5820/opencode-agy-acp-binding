import { PROVIDER_ID } from "../../shared/constants.js";
import type { SystemEntry } from "../../shared/types.js";

const DUPLICATE_INSTRUCTION_KEYS = new Set(["core/date", "core/environment"]);

export interface SystemPartLike {
  type?: string;
  text: string;
  metadata?: Record<string, unknown>;
}

interface InstructionSource {
  key: string;
  text: string;
}

function readInstructions(part: SystemPartLike): InstructionSource[] | undefined {
  const experimental = part.metadata?.experimental;
  if (!experimental || typeof experimental !== "object") return undefined;
  const list = (experimental as { instructions?: unknown }).instructions;
  if (!Array.isArray(list)) return undefined;
  const out: InstructionSource[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { key?: unknown; text?: unknown };
    if (typeof rec.key === "string" && typeof rec.text === "string") {
      out.push({ key: rec.key, text: rec.text });
    }
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Strips `core/date` and `core/environment` from OpenCode system parts because
 * `agy` already supplies OS/workspace/time context. Never mutates inputs.
 */
export function stripDuplicateSystemInstructions<T extends SystemPartLike>(system: readonly T[]): T[] {
  const out: T[] = [];
  for (const part of system) {
    const instructions = readInstructions(part);
    if (!instructions) {
      out.push(part);
      continue;
    }
    const filtered = instructions.filter((item) => !DUPLICATE_INSTRUCTION_KEYS.has(item.key));
    if (filtered.length === instructions.length) {
      out.push(part);
      continue;
    }
    if (filtered.length === 0) continue;
    const nextText = filtered.map((item) => item.text).join("\n\n");
    out.push({
      ...part,
      text: nextText,
      metadata: {
        ...part.metadata,
        experimental: {
          ...(part.metadata?.experimental as Record<string, unknown>),
          instructions: filtered,
        },
      },
    });
  }
  return out;
}

/**
 * Extracts structured, keyed system entries from OpenCode `ev.system` so dynamic
 * additions (such as newly discovered subdirectory `AGENTS.md`, agent instructions,
 * or skills) can be diffed surgically and appended without rebuilding the `agy` session.
 */
export function extractSystemEntries(system: readonly SystemPartLike[]): SystemEntry[] {
  const cleaned = stripDuplicateSystemInstructions(system);
  const entries: SystemEntry[] = [];
  let plainIndex = 0;

  for (const part of cleaned) {
    const instructions = readInstructions(part);
    if (instructions) {
      for (const inst of instructions) {
        const text = inst.text.trim();
        if (!text) continue;
        entries.push({ key: `inst:${inst.key}`, text });
      }
      continue;
    }
    const text = part.text.trim();
    if (!text) continue;
    entries.push({ key: `sys:${plainIndex++}`, text });
  }
  return entries;
}

/**
 * Stamps `providerMetadata[PROVIDER_ID]` on error/aborted `tool-result` parts inside
 * OpenCode's `session.hook("context")` before the AI SDK layer flattens error shapes.
 */
export function flagContextToolErrors(messages: readonly any[], providerId = PROVIDER_ID): any[] {
  return messages.map((msg) => {
    if (msg?.role !== "tool" || !Array.isArray(msg.content)) return msg;
    let changed = false;
    const content = msg.content.map((part: any) => {
      if (part?.type !== "tool-result") return part;
      const isError =
        part.isError === true ||
        part.output?.type === "error-text" ||
        part.output?.type === "error-json" ||
        part.status === "error";
      const isAborted =
        part.aborted === true ||
        part.status === "aborted" ||
        (typeof part.output?.value === "string" && /aborted|cancelled by user/i.test(part.output.value));
      if (!isError && !isAborted) return part;
      changed = true;
      return {
        ...part,
        providerMetadata: {
          ...part.providerMetadata,
          [providerId]: {
            ...(part.providerMetadata?.[providerId] as Record<string, unknown> | undefined),
            ...(isError ? { toolError: true } : {}),
            ...(isAborted ? { toolAborted: true } : {}),
          },
        },
      };
    });
    return changed ? { ...msg, content } : msg;
  });
}
