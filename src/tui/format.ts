import type {
  AccountStatus,
  CatalogSnapshot,
  SessionTransitionKind,
  TraceDirection,
  TraceFrameSummary,
} from "../shared/types.js";

export function formatTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 10_000) return `${Math.round(tokens / 1_000)}k`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(Math.round(tokens));
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0B";
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)}MB`;
  if (bytes >= 1_024) return `${(bytes / 1_024).toFixed(1)}KB`;
  return `${Math.round(bytes)}B`;
}

export interface BarSegments {
  filled: string;
  empty: string;
}

export function splitBar(fraction: number, width = 12): BarSegments {
  const safeWidth = Math.max(0, Math.floor(Number.isFinite(width) ? width : 0));
  if (safeWidth === 0) return { filled: "", empty: "" };

  const clamped = Math.max(0, Math.min(1, Number.isFinite(fraction) ? fraction : 0));
  if (clamped <= 0) {
    return { filled: "", empty: "─".repeat(safeWidth) };
  }

  let halfSteps = Math.round(clamped * safeWidth * 2);
  if (halfSteps === 0) {
    halfSteps = 1;
  }
  const full = Math.floor(halfSteps / 2);
  const hasHalf = halfSteps % 2 === 1 && full < safeWidth;
  const filledCells = full + (hasHalf ? 1 : 0);
  const emptyCells = Math.max(0, safeWidth - filledCells);

  return {
    filled: `${"━".repeat(full)}${hasHalf ? "╸" : ""}`,
    empty: "─".repeat(emptyCells),
  };
}

export function formatBar(fraction: number, width = 12): string {
  const { filled, empty } = splitBar(fraction, width);
  return `${filled}${empty}`;
}

export function formatResetCountdown(isoTime?: string, nowMs = Date.now()): string {
  if (!isoTime) return "";
  const target = Date.parse(isoTime);
  if (Number.isNaN(target)) return "";
  const diffSec = Math.max(0, Math.floor((target - nowMs) / 1000));
  if (diffSec < 60) return "<1m";
  const days = Math.floor(diffSec / 86_400);
  const hours = Math.floor((diffSec % 86_400) / 3_600);
  const mins = Math.floor((diffSec % 3_600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

export function formatTimeShort(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatDirection(direction: TraceDirection): string {
  if (direction === "tx") return "→";
  if (direction === "rx") return "←";
  return "•";
}

export function formatCompactActivity(activity: string): string {
  switch (activity) {
    case "waiting_tool":
      return "tool";
    case "streaming":
      return "run";
    case "stopped":
      return "stop";
    default:
      return activity;
  }
}

export function formatCompactFrame(frame: TraceFrameSummary): string {
  const dir = formatDirection(frame.direction);
  const cleanSummary = frame.summary.replace(/call_mcp_tool→/g, "");

  if (frame.channel === "mcp") {
    const toolMatch = /^tools\/call\((.+)\)$/.exec(frame.method);
    if (toolMatch) {
      const tool = toolMatch[1]!;
      return cleanSummary === tool ? `${dir} mcp ${tool}` : `${dir} mcp ${tool} ${cleanSummary}`;
    }
    return `${dir} mcp ${frame.method.replace(/^tools\//, "")} ${cleanSummary}`;
  }

  if (frame.channel === "system") {
    return `${dir} ${frame.method.replace(/^(?:session|agy):/, "")} ${cleanSummary}`;
  }

  if (frame.method === "stream:text") return `${dir} text ${cleanSummary}`;
  if (frame.method === "stream:thought") return `${dir} think ${cleanSummary}`;
  if (frame.method === "update:usage") return `${dir} usage ${cleanSummary.replace(/^ctx /, "")}`;
  if (frame.method === "update:tool_call" || frame.method === "update:tool_call_update") {
    return `${dir} tool ${cleanSummary}`;
  }
  if (frame.method === "update:config") return `${dir} config ${cleanSummary}`;
  if (frame.method === "permission") return `${dir} perm ${cleanSummary}`;
  if (frame.method.startsWith("session/")) {
    return `${dir} ${frame.method.slice("session/".length)} ${cleanSummary}`;
  }
  return `${dir} ${frame.method.replace(/^update:/, "")} ${cleanSummary}`;
}

export function formatTransition(kind: SessionTransitionKind): string {
  switch (kind) {
    case "reused":
      return "Cache Reused";
    case "resumed":
      return "Session Resumed";
    case "forked_tip":
      return "Native Fork (Cache)";
    case "forked_mid_rebuild":
      return "Mid-Fork Rebuild";
    case "compact_rebuild":
      return "Compact Rebuild";
    case "revert_rebuild":
      return "Revert Rebuild";
    case "unrevert_resumed":
      return "Unrevert Restored";
    case "cwd_changed":
      return "CWD Changed";
    default:
      return "New Session";
  }
}

export function formatCatalogBanner(
  catalog: CatalogSnapshot,
  account: AccountStatus,
): { text: string; tone: "info" | "success" | "warning" | "error" } {
  if (account.state === "missing_binary" || account.state === "too_old") {
    return { text: account.message ?? "agy CLI 不可用", tone: "error" };
  }
  if (account.state === "logged_out") {
    return { text: "未登录：请在终端执行 agy login 后刷新", tone: "warning" };
  }
  const activeCount = catalog.models.filter((m) => !m.hidden).length;
  if (catalog.phase === "loading" && activeCount === 0) {
    return { text: "模型列表正在加载...（完成后即可在 /models 选择）", tone: "info" };
  }
  if (catalog.phase === "refreshing") {
    return {
      text:
        activeCount > 0 ? `已加载 ${activeCount} 个缓存模型，正在后台刷新最新列表...` : "模型列表正在加载...",
      tone: "info",
    };
  }
  if (catalog.phase === "error" && activeCount === 0) {
    return { text: `模型加载失败: ${catalog.error ?? "未知错误"}`, tone: "error" };
  }
  if (catalog.error && activeCount > 0) {
    return { text: `${activeCount} 个模型（缓存，刷新失败: ${catalog.error}）`, tone: "warning" };
  }
  return {
    text: `${activeCount} 个模型已就绪`,
    tone: "success",
  };
}
