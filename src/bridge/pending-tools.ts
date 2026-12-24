import { MCP_SOFT_TIMEOUT_MS, STILL_RUNNING_TEXT } from "../shared/constants.js";
import type { BridgeCall, ToolOutcome } from "../shared/types.js";

export interface LateToolResult {
  callId: string;
  outcome: ToolOutcome;
}

interface PendingEntry {
  call: BridgeCall;
  claimed: boolean;
  timedOut: boolean;
  early?: ToolOutcome;
  settle?: (outcome: ToolOutcome) => void;
  timer?: ReturnType<typeof setTimeout>;
}

function canonicalKey(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalKey).join(",")}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalKey(rec[k])}`).join(",")}}`;
}

export class PendingTools {
  private readonly softTimeoutMs: number;
  private readonly onClaim?: (callId: string) => void;
  private readonly entries = new Map<string, PendingEntry>();
  private readonly late: LateToolResult[] = [];

  constructor(opts: { softTimeoutMs?: number; onClaim?: (callId: string) => void } = {}) {
    this.softTimeoutMs = opts.softTimeoutMs ?? MCP_SOFT_TIMEOUT_MS;
    this.onClaim = opts.onClaim;
  }

  expect(call: BridgeCall): void {
    if (this.entries.has(call.callId)) return;
    this.entries.set(call.callId, {
      call,
      claimed: false,
      timedOut: false,
    });
  }

  has(callId: string): boolean {
    return this.entries.has(callId);
  }

  /** True if the call is still active and has NOT timed out via soft timeout. */
  hasActive(callId: string): boolean {
    const entry = this.entries.get(callId);
    return Boolean(entry && !entry.timedOut);
  }

  private findUnclaimed(toolName: string, input: Record<string, unknown>): PendingEntry | undefined {
    const targetKey = canonicalKey(input);
    let fallback: PendingEntry | undefined;
    for (const entry of this.entries.values()) {
      if (entry.claimed || entry.call.toolName !== toolName) continue;
      if (canonicalKey(entry.call.input) === targetKey) return entry;
      fallback ??= entry;
    }
    return fallback;
  }

  claim(toolName: string, input: Record<string, unknown>): Promise<ToolOutcome> {
    const entry = this.findUnclaimed(toolName, input);
    if (!entry) {
      return Promise.resolve({
        text: `Unexpected MCP tool invocation for "${toolName}" (no matching ACP tool call)`,
        isError: true,
      });
    }
    entry.claimed = true;
    this.onClaim?.(entry.call.callId);

    if (entry.early) {
      const early = entry.early;
      this.entries.delete(entry.call.callId);
      return Promise.resolve(early);
    }

    return new Promise<ToolOutcome>((resolve) => {
      entry.settle = resolve;
      entry.timer = setTimeout(() => {
        entry.timedOut = true;
        entry.settle = undefined;
        entry.timer = undefined;
        resolve({ text: STILL_RUNNING_TEXT });
      }, this.softTimeoutMs);
      entry.timer.unref?.();
    });
  }

  abandon(toolName: string, input: Record<string, unknown>): boolean {
    const entry = this.findUnclaimed(toolName, input);
    if (!entry) return false;
    if (entry.timer) clearTimeout(entry.timer);
    this.entries.delete(entry.call.callId);
    return true;
  }

  abandonById(callId: string): void {
    const entry = this.entries.get(callId);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.settle) {
      const settle = entry.settle;
      entry.settle = undefined;
      settle({ text: STILL_RUNNING_TEXT });
    }
    entry.timedOut = true;
  }

  drop(callId: string): boolean {
    const entry = this.entries.get(callId);
    if (!entry || entry.claimed) return false;
    this.entries.delete(callId);
    return true;
  }

  resolve(callId: string, outcome: ToolOutcome): boolean {
    const entry = this.entries.get(callId);
    if (!entry) return false;
    if (entry.timedOut) {
      this.entries.delete(callId);
      this.late.push({ callId, outcome });
      return true;
    }
    if (entry.settle) {
      if (entry.timer) clearTimeout(entry.timer);
      this.entries.delete(callId);
      entry.settle(outcome);
      return true;
    }
    entry.early = outcome;
    return true;
  }

  rejectAll(text: string): void {
    const values = [...this.entries.values()];
    this.entries.clear();
    for (const entry of values) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.settle?.({ text, isError: true });
    }
  }

  takeLateResults(): LateToolResult[] {
    const out = [...this.late];
    this.late.length = 0;
    return out;
  }

  requeueLateResults(items: LateToolResult[]): void {
    if (items.length > 0) this.late.unshift(...items);
  }
}
