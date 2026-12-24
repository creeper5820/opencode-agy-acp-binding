import os from "node:os";
import path from "node:path";

export const PLUGIN_ID = "opencode-agy-acp-binding";
export const PROVIDER_ID = "antigravity";
export const PROVIDER_NAME = "Antigravity";
export const RPC_ID = "opencode-agy-acp-binding";
export const PANEL_NAME = "opencode-agy-acp-binding.panel";

export const AGY_PLUGIN_NAME = "opencode-agy-acp-binding";
export const AGY_PLUGIN_VERSION = "0.1.1";
export const AGY_MAIN_AGENT = "agy-acp-binding-main";
export const AGY_SIDE_AGENT = "agy-acp-binding-side";

export const BRIDGE_SERVER_NAME = `${AGY_PLUGIN_NAME}_bridge`;
export const BRIDGE_TOOL_NAME = "call_mcp_tool";
export const BRIDGE_URL_ENV = "AGY_ACP_BINDING_BRIDGE_URL";
export const BRIDGE_TOKEN_ENV = "AGY_ACP_BINDING_BRIDGE_TOKEN";
export const AGY_PATH_ENV = "OPENCODE_AGY_PATH";
export const TOOL_TIMEOUT_ENV = "OPENCODE_AGY_TOOL_TIMEOUT_MS";

export const MIN_AGY_VERSION = "1.5.10";
export const DEFAULT_CONTEXT_LIMIT = 1_048_576;
export const DEFAULT_OUTPUT_LIMIT = 65_536;

export const ALLOWED_BUILTINS = new Set(["list_resources", "read_resource", "manage_task"]);
export const MODE_CONFIG_ID = "mode";
export const MODEL_CONFIG_ID = "model";
export const THOUGHT_LEVEL_CONFIG_ID = "thought_level";

export const STARTUP_TIMEOUT_MS = 60_000;
export const DISCOVERY_TIMEOUT_MS = 30_000;
export const CONTROL_TIMEOUT_MS = 30_000;
export const CLOSE_TIMEOUT_MS = 3_000;
export const IDLE_TIMEOUT_MS = 300_000;
export const HANDOVER_TIMEOUT_MS = 10_000;
export const BRIDGE_CONNECT_TIMEOUT_MS = 15_000;
export const CANCEL_SETTLE_TIMEOUT_MS = 10_000;
export const MCP_SOFT_TIMEOUT_MS = 170_000;
export const MIN_TOOL_TIMEOUT_MS = 1_000;
export const MODELS_EXEC_TIMEOUT_MS = 30_000;
export const USAGE_EXEC_TIMEOUT_MS = 20_000;
export const LOGIN_STATUS_TIMEOUT_MS = 10_000;
export const USAGE_POLL_INTERVAL_MS = 300_000;
export const USAGE_MIN_REFRESH_GAP_MS = 15_000;
export const TRACE_COALESCE_MS = 100;
export const TRACE_SESSION_LIMIT = 300;
export const TRACE_GLOBAL_LIMIT = 150;
export const TRACE_MAX_PAYLOAD_CHARS = 16_384;
export const TRACE_DISK_SESSION_LIMIT = 80;
export const TRACE_DISK_PAYLOAD_CHARS = 4_096;
export const TRACE_DISK_MAX_FILES = 50;
export const MAX_PROMPT_BYTES = 160_000;
export const REVERT_ANCHOR_LIMIT = 6;

export const SIDE_POOL_KEY = "\0side";

export const SESSION_HEADER = "x-opencode-session-id";
export const KIND_HEADER = "x-opencode-request-kind";
export const FORK_HEADER = "x-opencode-agy-fork-source";
export const NONCE_HEADER = "x-opencode-agy-nonce";
export const AGY_MODEL_HEADER = "x-opencode-agy-model";
export const THOUGHT_LEVEL_HEADER = "x-opencode-agy-thought-level";
export const AGENT_HEADER = "x-opencode-agy-agent";

export const STILL_RUNNING_TEXT =
  "Still running in OpenCode (waiting on execution or user permission); the result will be sent with the next message.";
export const CANCELLED_TEXT = "Cancelled by user";

export const THOUGHT_LEVEL_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export function bindingDataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const base =
    platform === "win32"
      ? env.XDG_DATA_HOME ||
        env.LOCALAPPDATA ||
        path.join(env.USERPROFILE || env.HOME || os.homedir(), ".local", "share")
      : env.XDG_DATA_HOME || path.join(env.HOME || os.homedir(), ".local", "share");
  return path.join(base, "opencode", PLUGIN_ID);
}

export function bindingCacheDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const base =
    platform === "win32"
      ? env.XDG_CACHE_HOME ||
        env.LOCALAPPDATA ||
        path.join(env.USERPROFILE || env.HOME || os.homedir(), ".cache")
      : env.XDG_CACHE_HOME || path.join(env.HOME || os.homedir(), ".cache");
  return path.join(base, "opencode", PLUGIN_ID);
}
