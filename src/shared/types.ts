import type { THOUGHT_LEVEL_ORDER } from "./constants.js";

export type ThoughtLevel = (typeof THOUGHT_LEVEL_ORDER)[number];

export type AcpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "audio"; data: string; mimeType: string };

export interface AcpModelInfo {
  modelId: string;
  name?: string;
}

export interface AcpBaseModelOption {
  value: string;
  name: string;
}

export interface AcpConfigOption {
  id: string;
  name?: string;
  category?: string;
  type?: string;
  currentValue?: string;
  options?: Array<{ value: string; name?: string; description?: string }>;
}

export interface AcpTierInfo {
  name: string;
  id?: string;
  upgradeUri?: string;
}

export interface AcpTurnUsage {
  inputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  outputTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
}

export type AcpUsage = AcpTurnUsage;

export interface AcpToolCall {
  toolCallId: string;
  name?: string;
  title?: string;
  status?: "pending" | "in_progress" | "completed" | "failed" | string;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: Array<{ type?: string; content?: { type?: string; text?: string } }>;
}

export type AcpSessionUpdate =
  | { sessionUpdate: "agent_message_chunk"; content?: { type?: string; text?: string } }
  | { sessionUpdate: "agent_thought_chunk"; content?: { type?: string; text?: string } }
  | ({ sessionUpdate: "tool_call" } & AcpToolCall)
  | ({ sessionUpdate: "tool_call_update" } & AcpToolCall)
  | {
      sessionUpdate: "usage_update";
      used?: number;
      size?: number;
      _meta?: {
        antigravity?: {
          turnUsage?: AcpTurnUsage;
          compacted?: boolean;
          autoCompacted?: boolean;
        };
      };
    }
  | {
      sessionUpdate: "config_option_update";
      configOptions?: AcpConfigOption[];
    }
  | {
      sessionUpdate: string;
      [key: string]: unknown;
    };

export interface AcpPermissionOption {
  optionId: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always" | string;
  name?: string;
}

export interface AcpPermissionRequest {
  sessionId?: string;
  toolCall?: AcpToolCall;
  options?: AcpPermissionOption[];
}

export interface AcpPermissionResponse {
  outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
}

export interface AcpPromptCapabilities {
  image?: boolean;
  audio?: boolean;
  embeddedContext?: boolean;
}

export interface AcpInitializeResult {
  protocolVersion?: number;
  agentInfo?: { name?: string; version?: string };
  agentCapabilities?: {
    loadSession?: boolean;
    promptCapabilities?: AcpPromptCapabilities;
    sessionCapabilities?: {
      resume?: unknown;
      close?: unknown;
      fork?: unknown;
    };
    _meta?: {
      antigravity?: {
        tier?: boolean;
        systemPrompt?: { append?: boolean };
        turnUsage?: boolean;
      };
    };
  };
}

export interface PromptResult {
  stopReason: "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled" | string;
  usage?: AcpUsage;
}

export interface CatalogVariantEntry {
  id: ThoughtLevel;
  rawModelId: string;
  label?: string;
}

export interface CatalogModelEntry {
  id: string;
  name: string;
  family: string;
  rawModelId: string;
  variants: CatalogVariantEntry[];
  defaultVariant?: ThoughtLevel;
  contextLimit?: number;
  hidden?: boolean;
}

export type CatalogPhase = "loading" | "refreshing" | "ready" | "error";

export interface CatalogSnapshot {
  phase: CatalogPhase;
  source: "none" | "cache" | "live";
  models: CatalogModelEntry[];
  tier?: AcpTierInfo;
  updatedAt?: number;
  error?: string;
}

export interface AccountStatus {
  state: "logged_in" | "logged_out" | "missing_binary" | "too_old" | "unknown";
  identity: string;
  account?: string;
  methodLabel?: string;
  agyVersion?: string;
  message?: string;
}

export interface QuotaBucket {
  id: string;
  name: string;
  window: string;
  remainingFraction: number;
  resetTime?: string;
  description?: string;
}

export interface QuotaGroup {
  name: string;
  description?: string;
  buckets: QuotaBucket[];
}

export interface QuotaSnapshot {
  status: "idle" | "loading" | "ready" | "error";
  groups: QuotaGroup[];
  description?: string;
  updatedAt?: number;
  error?: string;
}

export type JSONSchema7 = Record<string, unknown>;

export interface BridgeToolDef {
  name: string;
  description?: string;
  inputSchema: JSONSchema7;
}

export interface BridgeCall {
  callId: string;
  toolName: string;
  input: Record<string, unknown>;
}

export interface ToolImage {
  data: string;
  mimeType: string;
}

export interface PiggybackPayload {
  textBlocks: string[];
  images?: ToolImage[];
  labels: string[];
}

export interface ToolOutcome {
  text: string;
  isError?: boolean;
  images?: ToolImage[];
  piggyback?: PiggybackPayload;
}

export interface SystemEntry {
  key: string;
  text: string;
}

export interface MetaStateSnapshot {
  agent: string;
  activeTools: string[];
  registeredTools: string[];
  systemEntries: Record<string, string>; // key -> sha256 hash
  seq: number;
}

export interface MetaDiff {
  changed: boolean;
  seq: number;
  agentChanged?: { from: string; to: string };
  addedTools: string[];
  removedTools: string[];
  newRegisteredTools: BridgeToolDef[];
  addedOrChangedEntries: SystemEntry[];
  removedEntryKeys: string[];
  renderedBlock?: string;
  nextState: MetaStateSnapshot;
}

export interface AutoCompactEvent {
  at: number;
  fromTokens: number;
  toTokens: number;
  reason: "explicit_signal" | "usage_drop";
}

export interface ContextMetrics {
  used: number;
  size: number;
  percent: number;
  lastInputTokens: number;
  lastCacheReadTokens: number;
  cacheHitRate: number;
  totalInputTokens: number;
  totalCacheReadTokens: number;
  totalOutputTokens: number;
  autoCompactCount: number;
  lastAutoCompact?: AutoCompactEvent;
}

export type SessionTransitionKind =
  | "new"
  | "reused"
  | "resumed"
  | "forked_tip"
  | "forked_mid_rebuild"
  | "compact_rebuild"
  | "revert_rebuild"
  | "unrevert_resumed"
  | "cwd_changed";

export interface SessionBindingSnapshot {
  sessionID: string;
  agySessionId?: string;
  agent?: string;
  modelId?: string;
  thoughtLevel?: string;
  rawAgyModelId?: string;
  reused: boolean;
  lastTransition: SessionTransitionKind;
  metaSeq: number;
  activity: string;
  context: ContextMetrics;
  updatedAt: number;
}

export type TraceChannel = "acp" | "mcp" | "system";
export type TraceDirection = "tx" | "rx" | "internal";
export type TraceKind = "request" | "response" | "notification" | "error" | "event";
export type TraceStatus = "ok" | "pending" | "denied" | "error" | "warning";

export interface TraceFrameSummary {
  seq: number;
  ts: number;
  sessionID: string;
  agySessionId?: string;
  channel: TraceChannel;
  direction: TraceDirection;
  kind: TraceKind;
  status: TraceStatus;
  rpcId?: string | number;
  method: string;
  summary: string;
  bytes: number;
  durationMs?: number;
  chunks?: number;
}

export interface TraceFrameDetail extends TraceFrameSummary {
  payload: string;
  truncated: boolean;
}

export interface BindingStatusSnapshot {
  account: AccountStatus;
  catalog: CatalogSnapshot;
  quota: QuotaSnapshot;
  session?: SessionBindingSnapshot;
  sessions?: Record<string, SessionBindingSnapshot>;
  deletedSessionIDs?: string[];
  sessionsCount: number;
  updatedAt: number;
}

export interface BindingAlert {
  level: "info" | "warning" | "error";
  title: string;
  message: string;
  sessionID?: string;
  at: number;
}
