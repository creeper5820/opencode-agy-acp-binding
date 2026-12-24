import { createHash } from "node:crypto";
import { BRIDGE_SERVER_NAME } from "../../shared/constants.js";
import type { BridgeToolDef, MetaDiff, MetaStateSnapshot, SystemEntry } from "../../shared/types.js";

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 24);
}

function escapeAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/**
 * Formats a compact deterministic signature string for a tool without depending
 * on the bridge layer (keeps `core/meta` strictly decoupled).
 */
function formatToolLine(tool: BridgeToolDef): string {
  const props =
    tool.inputSchema &&
    typeof tool.inputSchema.properties === "object" &&
    tool.inputSchema.properties !== null
      ? (tool.inputSchema.properties as Record<string, Record<string, unknown>>)
      : undefined;
  if (!props || Object.keys(props).length === 0) return `- ${tool.name}`;
  const req = new Set(Array.isArray(tool.inputSchema.required) ? tool.inputSchema.required.map(String) : []);
  const params = Object.entries(props).map(([k, v]) => {
    const t = typeof v?.type === "string" ? v.type : Array.isArray(v?.type) ? v.type.join("|") : "any";
    return `${k}${req.has(k) ? "" : "?"}: ${t}`;
  });
  const sig = `${tool.name}(${params.join(", ")})`;
  return `- ${sig.length > 300 ? `${sig.slice(0, 296)}...)` : sig}`;
}

function renderToolsBlock(tools: readonly BridgeToolDef[]): string {
  return [...tools]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(formatToolLine)
    .join("\n");
}

/**
 * Builds the immutable Static Base System prompt injected ONCE on `session/new`.
 * Keeping this prefix stable across agent switches and dynamic meta changes
 * preserves `agy`'s Prompt Cache for the lifetime of the session.
 */
export function buildBaseSystemPrompt(opts: {
  initialAgent: string;
  initialEntries: readonly SystemEntry[];
  registeredTools: readonly BridgeToolDef[];
  activeToolNames: readonly string[];
}): string {
  const sections: string[] = [];

  sections.push(
    [
      "## OpenCode ACP Binding Protocol",
      `- Invoke OpenCode tools exclusively via \`call_mcp_tool\` with \`ServerName: "${BRIDGE_SERVER_NAME}"\`.`,
      "- All available OpenCode tools are registered up front in this session. Their active permissions and your current Agent mode (e.g. plan, build, or custom agents) are managed dynamically via `<opencode-meta-update>` blocks appended during the conversation.",
      "- Always treat the latest `<opencode-meta-update>` as authoritative for your active Agent mode, allowed tools, and appended instructions (such as newly loaded `AGENTS.md` files).",
      "- Never attempt to call a tool that the latest `<opencode-meta-update>` marks as unavailable in the current Agent mode.",
      "- If a tool result ends with an `<opencode-user-steer>` block, treat it with the same authority and immediate priority as a new user message: pivot or respond to it immediately on your next step before continuing older work.",
      "- Output formatting (overrides Antigravity `<communication_style>` and `<artifacts>`): your responses are rendered in OpenCode's terminal UI, which prints raw URLs in Markdown links. NEVER format file references as `[name](file:///...)` links — always refer to files using plain paths or inline code (e.g., `` `src/foo.ts` `` or `` `src/foo.ts:42` ``). Ignore Antigravity artifact/brain directory instructions and carousel syntax; follow OpenCode's own workspace and mode rules instead.",
    ].join("\n"),
  );

  if (opts.registeredTools.length > 0) {
    sections.push(`## Registered OpenCode Tools\n${renderToolsBlock(opts.registeredTools)}`);
  }

  const activeList = [...opts.activeToolNames].sort().join(", ") || "(none)";
  sections.push(`## Initial Agent Mode\n- agent: ${opts.initialAgent}\n- active_tools: ${activeList}`);

  if (opts.initialEntries.length > 0) {
    const body = opts.initialEntries.map((e) => e.text).join("\n\n");
    sections.push(body);
  }

  return sections.join("\n\n");
}

export function createInitialMetaState(opts: {
  agent: string;
  activeTools: readonly string[];
  registeredTools: readonly string[];
  entries: readonly SystemEntry[];
}): MetaStateSnapshot {
  const systemEntries: Record<string, string> = {};
  for (const entry of opts.entries) {
    systemEntries[entry.key] = sha256(entry.text);
  }
  return {
    agent: opts.agent,
    activeTools: [...new Set(opts.activeTools)].sort(),
    registeredTools: [...new Set(opts.registeredTools)].sort(),
    systemEntries,
    seq: 0,
  };
}

/**
 * Computes the minimal incremental diff between `prev` and the current turn's
 * Agent mode, active tools, newly registered tools, and system/meta entries.
 * Returns `{ changed: false }` when nothing changed (zero extra tokens sent).
 */
export function computeMetaDiff(
  prev: MetaStateSnapshot,
  next: {
    agent: string;
    activeTools: readonly string[];
    newRegisteredTools?: readonly BridgeToolDef[];
    entries: readonly SystemEntry[];
  },
): MetaDiff {
  const nextActiveSorted = [...new Set(next.activeTools)].sort();
  const prevActiveSet = new Set(prev.activeTools);
  const nextActiveSet = new Set(nextActiveSorted);

  const addedTools = nextActiveSorted.filter((t) => !prevActiveSet.has(t));
  const removedTools = prev.activeTools.filter((t) => !nextActiveSet.has(t));
  const newRegisteredTools = [...(next.newRegisteredTools ?? [])];

  const agentChanged = prev.agent !== next.agent ? { from: prev.agent, to: next.agent } : undefined;

  const nextSystemMap: Record<string, string> = {};
  const addedOrChangedEntries: SystemEntry[] = [];
  for (const entry of next.entries) {
    const hash = sha256(entry.text);
    nextSystemMap[entry.key] = hash;
    if (prev.systemEntries[entry.key] !== hash) {
      addedOrChangedEntries.push(entry);
    }
  }

  const removedEntryKeys = Object.keys(prev.systemEntries).filter((k) => !(k in nextSystemMap));

  const changed = Boolean(
    agentChanged ||
      addedTools.length > 0 ||
      removedTools.length > 0 ||
      newRegisteredTools.length > 0 ||
      addedOrChangedEntries.length > 0 ||
      removedEntryKeys.length > 0,
  );

  const nextRegistered = [
    ...new Set([...prev.registeredTools, ...newRegisteredTools.map((t) => t.name)]),
  ].sort();

  const nextSeq = changed ? prev.seq + 1 : prev.seq;
  const nextState: MetaStateSnapshot = {
    agent: next.agent,
    activeTools: nextActiveSorted,
    registeredTools: nextRegistered,
    systemEntries: nextSystemMap,
    seq: nextSeq,
  };

  if (!changed) {
    return {
      changed: false,
      seq: prev.seq,
      addedTools: [],
      removedTools: [],
      newRegisteredTools: [],
      addedOrChangedEntries: [],
      removedEntryKeys: [],
      nextState,
    };
  }

  const lines: string[] = [`<opencode-meta-update seq="${nextSeq}">`];

  if (agentChanged) {
    lines.push(
      `  <agent-mode from="${escapeAttr(agentChanged.from)}" to="${escapeAttr(agentChanged.to)}" />`,
    );
  }

  if (addedTools.length > 0 || removedTools.length > 0 || agentChanged) {
    lines.push(
      `  <active-tools active="${escapeAttr(nextActiveSorted.join(",") || "none")}"${addedTools.length > 0 ? ` added="${escapeAttr(addedTools.join(","))}"` : ""}${removedTools.length > 0 ? ` removed="${escapeAttr(removedTools.join(","))}"` : ""} />`,
    );
  }

  if (newRegisteredTools.length > 0) {
    lines.push("  <registered-tools-added>");
    lines.push(renderToolsBlock(newRegisteredTools));
    lines.push("  </registered-tools-added>");
  }

  if (addedOrChangedEntries.length > 0) {
    lines.push("  <instructions-append>");
    for (const entry of addedOrChangedEntries) {
      lines.push(`    <entry key="${escapeAttr(entry.key)}">`);
      lines.push(entry.text);
      lines.push("    </entry>");
    }
    lines.push("  </instructions-append>");
  }

  if (removedEntryKeys.length > 0) {
    lines.push(`  <instructions-removed keys="${escapeAttr(removedEntryKeys.join(","))}" />`);
  }

  lines.push("</opencode-meta-update>");

  return {
    changed: true,
    seq: nextSeq,
    agentChanged,
    addedTools,
    removedTools,
    newRegisteredTools,
    addedOrChangedEntries,
    removedEntryKeys,
    renderedBlock: lines.join("\n"),
    nextState,
  };
}

/**
 * Builds a concise reaffirmation block sent right after `agy` performs an internal
 * auto-compaction so the model never forgets active Agent mode constraints or key rules.
 */
export function buildPostAutoCompactReaffirmBlock(
  state: MetaStateSnapshot,
  entries: readonly SystemEntry[],
): string {
  const lines: string[] = [
    `<opencode-meta-update seq="${state.seq}" reason="post-agy-auto-compact">`,
    `  <agent-mode current="${escapeAttr(state.agent)}" />`,
    `  <active-tools active="${escapeAttr(state.activeTools.join(",") || "none")}" />`,
  ];
  if (entries.length > 0) {
    lines.push("  <instructions-reaffirmed>");
    for (const entry of entries) {
      lines.push(`    <entry key="${escapeAttr(entry.key)}">`);
      lines.push(entry.text);
      lines.push("    </entry>");
    }
    lines.push("  </instructions-reaffirmed>");
  }
  lines.push("</opencode-meta-update>");
  return lines.join("\n");
}
