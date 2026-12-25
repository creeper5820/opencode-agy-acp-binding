import { createHash } from "node:crypto";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { extractBaseModelOptions } from "../acp/discovery.js";
import type { AgyAcpProcess, AgySessionOpenParams, AgySessionOpenResult, PoolEntry } from "../acp/process.js";
import { AgyAcpProcess as ProcessClass } from "../acp/process.js";
import { McpBridge } from "../bridge/mcp-server.js";
import { PendingTools } from "../bridge/pending-tools.js";
import { decidePermission } from "../bridge/permission.js";
import type { CatalogService } from "../core/catalog/service.js";
import type { ResolvedAgyModel } from "../core/catalog/variants.js";
import type { SessionRecord } from "../core/sync/sync-planner.js";
import { ContextTracker } from "../core/telemetry/context-tracker.js";
import {
  AGY_MAIN_AGENT,
  AGY_SIDE_AGENT,
  BRIDGE_CONNECT_TIMEOUT_MS,
  BRIDGE_TOKEN_ENV,
  BRIDGE_URL_ENV,
  CANCELLED_TEXT,
  MCP_SOFT_TIMEOUT_MS,
} from "../shared/constants.js";
import type {
  AcpContentBlock,
  AcpSessionUpdate,
  BridgeToolDef,
  ContextMetrics,
  MetaStateSnapshot,
  PromptResult,
  SessionBindingSnapshot,
  SessionTransitionKind,
} from "../shared/types.js";
import { AgyBindingError, classifyAgyError } from "./errors.js";
import type { StatusHub } from "./status-hub.js";
import { StreamMapper } from "./stream-mapper.js";

class Signal {
  private waiters: Array<() => void> = [];

  wait(): Promise<void> {
    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }

  fire(): void {
    const list = this.waiters;
    this.waiters = [];
    for (const wake of list) wake();
  }
}

export type TurnQueueEvent =
  | { kind: "part"; part: LanguageModelV3StreamPart; bridgeCallId?: string }
  | { kind: "violation"; toolName: string };

export class LiveTurn {
  readonly queue: TurnQueueEvent[] = [];
  readonly mapper: StreamMapper;
  readonly parked = new Set<string>();
  readonly pendingBridgeParts = new Map<string, LanguageModelV3StreamPart>();
  readonly signal = new Signal();
  settled?: { result?: PromptResult; error?: unknown };
  aborted?: unknown;
  done: Promise<void> = Promise.resolve();
  detachAbort?: () => void;
  interruptWrite?: Promise<void>;
  answered = false;
  hasDeferred = false;
  inputHashes?: string[];

  constructor(idPrefix = "") {
    this.mapper = new StreamMapper(idPrefix);
  }

  setAbortSignal(signal: AbortSignal | undefined, onAbort: (reason: unknown) => void): void {
    this.detachAbort?.();
    this.detachAbort = undefined;
    if (!signal) return;
    const listener = () => onAbort(signal.reason);
    signal.addEventListener("abort", listener, { once: true });
    this.detachAbort = () => signal.removeEventListener("abort", listener);
  }
}

export interface LiveSessionDeps {
  agyPath: () => string;
  env: NodeJS.ProcessEnv;
  ensurePlugin: () => Promise<void>;
  catalog: CatalogService;
  statusHub: StatusHub;
  softTimeoutMs?: number;
  idleTimeoutMs?: number;
  controlTimeoutMs?: number;
  bridgeConnectTimeoutMs?: number;
  log: (level: "info" | "warn", msg: string) => void;
}

export interface LiveSessionConfig {
  sessionKey: string;
  fingerprint: string;
  cwd: string;
  sideCall?: boolean;
  tools: BridgeToolDef[];
  activeTools: ReadonlySet<string>;
  agentMode: string;
  baseSystemPrompt: string;
  modelTarget: ResolvedAgyModel;
  resumeId?: string;
  forkFromId?: string;
  initialContext?: ContextMetrics;
}

export function stableFingerprint(accountIdentity: string, cwd: string): string {
  return createHash("sha256").update(JSON.stringify({ accountIdentity, cwd })).digest("hex");
}

function definedOnly<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) (out as Record<string, unknown>)[k] = v;
  }
  return out;
}

function formatTokensCompact(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return String(tokens);
}

/**
 * Owns one live `agy acp` child process, its local `McpBridge`, `PendingTools`,
 * `ContextTracker`, `MetaStateSnapshot`, and active `LiveTurn`.
 */
export class LiveSession implements PoolEntry {
  readonly proc: AgyAcpProcess;
  readonly bridge?: McpBridge;
  readonly pending: PendingTools;
  readonly contextTracker: ContextTracker;
  readonly fingerprint: string;
  readonly sessionKey: string;
  readonly cwd: string;
  readonly sideCall: boolean;

  traceSessionID: string;

  private deps: LiveSessionDeps;

  agySessionId = "";
  currentBaseModelId?: string;
  currentThoughtLevel?: string;
  currentRawModelId?: string;
  currentAgentMode: string;
  lastTransition: SessionTransitionKind = "new";
  activity = "idle";

  turn?: LiveTurn;
  busy = false;
  dead = false;
  record?: SessionRecord;
  metaState?: MetaStateSnapshot;
  resumed = false;
  forked = false;
  needsPendingTurnRecovery = false;
  needsFreshSync = false;
  turnSeq = 0;

  private readonly toolCalls = new Map<string, Record<string, unknown>>();
  private readonly callOrder: string[] = [];
  private readonly deferredBlocks: AcpContentBlock[] = [];
  private deferredFromIndex?: number;

  private constructor(
    proc: AgyAcpProcess,
    bridge: McpBridge | undefined,
    pending: PendingTools,
    deps: LiveSessionDeps,
    config: LiveSessionConfig,
  ) {
    this.proc = proc;
    this.bridge = bridge;
    this.pending = pending;
    this.deps = deps;
    this.fingerprint = config.fingerprint;
    this.sessionKey = config.sessionKey;
    this.traceSessionID = config.sessionKey;
    this.cwd = config.cwd;
    this.sideCall = Boolean(config.sideCall);
    this.currentAgentMode = config.agentMode;

    this.contextTracker = new ContextTracker({
      onContextLimit: (size) => {
        const target = this.currentBaseModelId ?? this.currentRawModelId;
        if (target) void this.deps.catalog.updateContextLimit(target, size);
      },
      onAutoCompact: (event) => {
        const msg = `Antigravity internally auto-compacted context (${formatTokensCompact(event.fromTokens)} → ${formatTokensCompact(event.toTokens)}). Agent mode & rules will be reaffirmed on next step.`;
        this.deps.statusHub.tracer.recordSystemEvent({
          sessionID: this.sessionKey,
          agySessionId: this.agySessionId,
          method: "agy:auto_compact",
          summary: `${formatTokensCompact(event.fromTokens)} → ${formatTokensCompact(event.toTokens)} (${event.reason})`,
          payload: event,
          status: "warning",
        });
        this.deps.statusHub.emitAlert({
          level: "warning",
          title: "Antigravity Auto-Compact",
          message: msg,
          ...(this.sideCall ? {} : { sessionID: this.sessionKey }),
        });
        this.publishStatus();
      },
    });

    void proc.exited.then(() => {
      this.dead = true;
      this.activity = "stopped";
      this.pending.rejectAll(CANCELLED_TEXT);
      void this.bridge?.close();
      this.publishStatus();
    });

    proc.onPermissionRequest((req) => this.handlePermission(req));
  }

  static async create(deps: LiveSessionDeps, config: LiveSessionConfig): Promise<LiveSession> {
    try {
      await deps.ensurePlugin();
    } catch (error) {
      if (error instanceof AgyBindingError) throw error;
      throw new AgyBindingError(
        "plugin_install",
        `agy plugin install failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }

    let live: LiveSession | undefined;
    const pending = new PendingTools({
      softTimeoutMs: deps.softTimeoutMs ?? MCP_SOFT_TIMEOUT_MS,
      onClaim: (id) => live?.markClaimed(id),
    });

    const bridge = config.sideCall
      ? undefined
      : await McpBridge.start({
          tools: config.tools,
          activeTools: config.activeTools,
          agentMode: config.agentMode,
          pending,
          log: (m) => (live ? live.deps : deps).log("warn", `bridge: ${m}`),
          onWire: (ev) => {
            (live ? live.deps : deps).statusHub.tracer.recordMcp({
              sessionID: live?.traceSessionID ?? config.sessionKey,
              agySessionId: live?.agySessionId,
              direction: ev.direction,
              kind: ev.kind,
              method: ev.method,
              status: ev.status,
              summary: ev.summary,
              payload: ev.payload,
              bytes: ev.bytes,
              durationMs: ev.durationMs,
            });
          },
        });

    if (bridge) {
      deps.statusHub.tracer.addSecret(bridge.token);
    }

    const childEnv: NodeJS.ProcessEnv = {
      ...deps.env,
      ...(bridge
        ? {
            [BRIDGE_URL_ENV]: bridge.url,
            [BRIDGE_TOKEN_ENV]: bridge.token,
          }
        : {}),
    };

    let proc: AgyAcpProcess | undefined;
    try {
      proc = await ProcessClass.start({
        binaryPath: deps.agyPath(),
        args: ["acp", "--agent", config.sideCall ? AGY_SIDE_AGENT : AGY_MAIN_AGENT],
        cwd: config.cwd,
        env: childEnv,
        idleTimeoutMs: deps.idleTimeoutMs,
        controlTimeoutMs: deps.controlTimeoutMs,
        onWire: (ev) => {
          (live ? live.deps : deps).statusHub.tracer.recordAcp({
            sessionID: live?.traceSessionID ?? config.sessionKey,
            agySessionId: live?.agySessionId,
            direction: ev.direction,
            kind: ev.kind,
            id: ev.id,
            method: ev.method,
            payload: ev.payload,
            bytes: ev.bytes,
            durationMs: ev.durationMs,
          });
        },
      });

      live = new LiveSession(proc, bridge, pending, deps, config);
      const openParams: AgySessionOpenParams = {
        cwd: config.cwd,
        ...(config.baseSystemPrompt ? { systemPromptAppend: config.baseSystemPrompt } : {}),
        modelId: config.modelTarget.rawModelId,
        baseModelId: config.modelTarget.baseModelId,
        thoughtLevel: config.modelTarget.thoughtLevel,
      };

      if (config.resumeId) {
        await live.resumeOrOpen(config.resumeId, openParams, config.modelTarget);
        if (live.resumed && config.initialContext) {
          live.contextTracker.restoreFromMetrics(live.agySessionId, config.initialContext);
        }
      } else if (config.forkFromId) {
        await live.forkOrOpen(config.forkFromId, openParams, config.modelTarget);
      } else {
        await live.openSession(openParams, config.modelTarget, "new");
      }

      if (!config.sideCall && config.tools.length > 0 && bridge) {
        const connected = await bridge.waitForClient(
          deps.bridgeConnectTimeoutMs ?? BRIDGE_CONNECT_TIMEOUT_MS,
        );
        if (!connected) {
          throw new AgyBindingError(
            "bridge_unreachable",
            "agy did not connect to the OpenCode MCP tool bridge in time.",
          );
        }
      }

      live.publishStatus();
      return live;
    } catch (error) {
      const classified = classifyAgyError(error);
      if (classified.code === "auth_required") {
        deps.statusHub.emitAlert({
          level: "error",
          title: "Antigravity Login Required",
          message: classified.message,
          ...(config.sideCall ? {} : { sessionID: config.sessionKey }),
        });
      }
      await proc?.dispose().catch(() => {});
      await bridge?.close().catch(() => {});
      throw classified;
    }
  }

  /**
   * Synchronizes the full tool registry (hot-registering newly seen tools) and updates
   * the runtime mode gate for the active Agent without rebuilding the `agy` session.
   */
  syncToolsAndMode(
    allTools: readonly BridgeToolDef[],
    activeTools: ReadonlySet<string>,
    agentMode: string,
  ): BridgeToolDef[] {
    this.currentAgentMode = agentMode;
    if (!this.bridge) return [];
    const added = this.bridge.registerTools(allTools);
    this.bridge.setActiveTools(activeTools, agentMode);
    return added;
  }

  async ensureModel(target: ResolvedAgyModel): Promise<void> {
    const unchanged =
      this.currentRawModelId === target.rawModelId &&
      this.currentBaseModelId === target.baseModelId &&
      this.currentThoughtLevel === target.thoughtLevel;
    if (unchanged) return;
    await this.proc.applyModelAndThought(this.agySessionId, {
      rawModelId: target.rawModelId,
      baseModelId: target.baseModelId,
      thoughtLevel: target.thoughtLevel,
    });
    this.currentRawModelId = target.rawModelId;
    this.currentBaseModelId = target.baseModelId;
    this.currentThoughtLevel = target.thoughtLevel;
    this.publishStatus();
  }

  private async absorbOpenResult(
    res: AgySessionOpenResult,
    target: ResolvedAgyModel,
    transition: SessionTransitionKind,
  ): Promise<void> {
    this.agySessionId = res.sessionId;
    this.currentBaseModelId = target.baseModelId;
    this.currentThoughtLevel = target.thoughtLevel;
    this.currentRawModelId = res.currentModelId ?? target.rawModelId;
    this.lastTransition = transition;
    this.contextTracker.resetForSession(res.sessionId);

    const baseModels = extractBaseModelOptions(res.configOptions);
    void this.deps.catalog.mergeObservedSessionMetadata({
      availableModels: res.models,
      baseModels,
      tier: res.tier,
    });
    this.publishStatus();
  }

  async openSession(
    params: AgySessionOpenParams,
    target: ResolvedAgyModel,
    transition: SessionTransitionKind = "new",
  ): Promise<void> {
    await this.closeCurrentAgySession();
    this.resumed = false;
    this.forked = false;
    this.needsPendingTurnRecovery = false;
    this.needsFreshSync = false;
    const res = await this.proc.newSession(params);
    await this.absorbOpenResult(res, target, transition);
  }

  async resumeOrOpen(
    sessionId: string,
    params: AgySessionOpenParams,
    target: ResolvedAgyModel,
    transition: SessionTransitionKind = "resumed",
  ): Promise<boolean> {
    try {
      await this.closeCurrentAgySession();
      const res = await this.proc.resumeSession(sessionId, params);
      this.resumed = true;
      this.forked = false;
      await this.absorbOpenResult(res, target, transition);
      return true;
    } catch (error) {
      if (this.dead) throw error;
      this.deps.log(
        "warn",
        `session/resume failed for ${sessionId.slice(0, 8)}, opening fresh session: ${error instanceof Error ? error.message : String(error)}`,
      );
      await this.openSession(params, target, "new");
      return false;
    }
  }

  async forkOrOpen(
    sourceSessionId: string,
    params: AgySessionOpenParams,
    target: ResolvedAgyModel,
  ): Promise<boolean> {
    if (!this.proc.supportsFork) {
      await this.openSession(params, target, "forked_mid_rebuild");
      return false;
    }
    try {
      await this.closeCurrentAgySession();
      const res = await this.proc.forkSession(sourceSessionId, params);
      this.forked = true;
      this.resumed = false;
      await this.absorbOpenResult(res, target, "forked_tip");
      return true;
    } catch (error) {
      if (this.dead) throw error;
      this.deps.log(
        "warn",
        `session/fork failed from ${sourceSessionId.slice(0, 8)}, opening fresh session: ${error instanceof Error ? error.message : String(error)}`,
      );
      await this.openSession(params, target, "forked_mid_rebuild");
      return false;
    }
  }

  async closeCurrentAgySession(): Promise<void> {
    this.toolCalls.clear();
    this.callOrder.length = 0;
    this.deferredBlocks.length = 0;
    this.deferredFromIndex = undefined;
    this.pending.rejectAll(CANCELLED_TEXT);
    this.pending.takeLateResults();
    const prev = this.agySessionId;
    this.agySessionId = "";
    this.record = undefined;
    if (prev && !this.proc.isDead) {
      await this.proc.closeSession(prev);
    }
  }

  deferBlocks(blocks: AcpContentBlock[], fromIndex?: number): void {
    if (blocks.length === 0) return;
    if (this.deferredBlocks.length === 0 && fromIndex !== undefined) {
      this.deferredFromIndex = fromIndex;
    } else if (fromIndex !== undefined && this.deferredFromIndex !== undefined) {
      this.deferredFromIndex = Math.min(this.deferredFromIndex, fromIndex);
    }
    this.deferredBlocks.push(...blocks);
  }

  takeDeferredBlocks(): AcpContentBlock[] {
    this.deferredFromIndex = undefined;
    return this.deferredBlocks.splice(0);
  }

  takeDeferred(): { blocks: AcpContentBlock[]; fromIndex?: number } {
    const fromIndex = this.deferredFromIndex;
    this.deferredFromIndex = undefined;
    return { blocks: this.deferredBlocks.splice(0), fromIndex };
  }

  setActivity(activity: string): void {
    this.activity = activity;
    this.publishStatus();
  }

  buildSnapshot(activityOverride?: string): SessionBindingSnapshot {
    return {
      sessionID: this.sessionKey,
      ...(this.agySessionId ? { agySessionId: this.agySessionId } : {}),
      ...(this.currentAgentMode ? { agent: this.currentAgentMode } : {}),
      ...(this.currentBaseModelId ? { modelId: this.currentBaseModelId } : {}),
      ...(this.currentThoughtLevel ? { thoughtLevel: this.currentThoughtLevel } : {}),
      ...(this.currentRawModelId ? { rawAgyModelId: this.currentRawModelId } : {}),
      reused:
        this.lastTransition === "reused" ||
        this.lastTransition === "resumed" ||
        this.lastTransition === "unrevert_resumed" ||
        this.lastTransition === "forked_tip",
      lastTransition: this.lastTransition,
      metaSeq: this.metaState?.seq ?? 0,
      activity: activityOverride ?? this.activity,
      context: this.contextTracker.getMetrics(),
      updatedAt: Date.now(),
    };
  }

  rebindDeps(deps: LiveSessionDeps): void {
    this.deps = deps;
    if (this.bridge) {
      deps.statusHub.tracer.addSecret(this.bridge.token);
    }
  }

  publishStatus(): void {
    if (this.sideCall) return;
    this.deps.statusHub.updateSession(this.buildSnapshot());
  }

  private handlePermission(req: Parameters<typeof decidePermission>[0]) {
    const decision = decidePermission(req, { sideCall: this.sideCall });
    if (decision.allowed && decision.classification.kind === "bridge") {
      this.parkBridgeCall(decision.classification.call.callId);
    }
    return decision.response;
  }

  private markClaimed(callId: string): void {
    this.parkBridgeCall(callId);
  }

  private parkBridgeCall(callId: string): void {
    const turn = this.turn;
    if (!turn) return;
    if (!turn.parked.has(callId)) {
      turn.parked.add(callId);
      this.flushParkedBridgeCalls(turn);
      turn.signal.fire();
    }
  }

  private flushParkedBridgeCalls(turn: LiveTurn): void {
    for (const id of [...this.callOrder]) {
      if (!turn.parked.has(id)) continue;
      const part = turn.pendingBridgeParts.get(id);
      if (!part) continue;
      turn.pendingBridgeParts.delete(id);
      turn.queue.push({ kind: "part", part, bridgeCallId: id });
    }
  }

  private dropUnparkedBridgeCall(turn: LiveTurn, id: string): void {
    if (turn.parked.has(id) || !turn.pendingBridgeParts.delete(id)) return;
    this.pending.drop(id);
    const idx = this.callOrder.indexOf(id);
    if (idx >= 0) this.callOrder.splice(idx, 1);
    this.flushParkedBridgeCalls(turn);
  }

  startTurn(blocks: AcpContentBlock[], idPrefix = ""): LiveTurn {
    const sessionId = this.agySessionId;
    const turn = new LiveTurn(idPrefix);
    this.turn = turn;
    this.activity = "streaming";
    this.contextTracker.beginTurn();
    this.publishStatus();

    const unsubscribe = this.proc.onUpdate(sessionId, (u: AcpSessionUpdate) => {
      if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") {
        const tc = u as unknown as Record<string, unknown> & { toolCallId?: string };
        if (typeof tc.toolCallId === "string") {
          const merged = { ...this.toolCalls.get(tc.toolCallId), ...definedOnly(tc) };
          this.toolCalls.set(tc.toolCallId, merged);
        }
      }

      if (
        u.sessionUpdate === "tool_call_update" &&
        (u.status === "failed" || u.status === "completed") &&
        typeof u.toolCallId === "string" &&
        turn.pendingBridgeParts.has(u.toolCallId)
      ) {
        this.dropUnparkedBridgeCall(turn, u.toolCallId);
      }

      this.contextTracker.observeUpdate(sessionId, u);
      if (u.sessionUpdate === "usage_update") {
        this.publishStatus();
      }

      const ev = turn.mapper.map(u);
      const terminalOnArrival =
        u.sessionUpdate === "tool_call" && (u.status === "failed" || u.status === "completed");
      if (ev.bridgeCall && (this.sideCall || terminalOnArrival)) {
        ev.parts = ev.parts.filter(
          (p) => !(p.type === "tool-call" && p.toolCallId === ev.bridgeCall?.callId),
        );
        ev.bridgeCall = undefined;
      }

      if (ev.bridgeCall) {
        this.pending.expect(ev.bridgeCall);
        this.callOrder.push(ev.bridgeCall.callId);
      }

      for (const part of ev.parts) {
        const isBridge = part.type === "tool-call" && part.toolCallId === ev.bridgeCall?.callId;
        if (isBridge) {
          turn.pendingBridgeParts.set(part.toolCallId, part);
          this.flushParkedBridgeCalls(turn);
        } else {
          turn.queue.push({ kind: "part", part });
        }
      }

      if (ev.violation) {
        turn.queue.push({ kind: "violation", toolName: ev.violation.toolName });
        this.proc.cancel(sessionId);
      }

      turn.signal.fire();
    });

    const cleanupOnSettle = () => {
      for (const id of [...turn.pendingBridgeParts.keys()]) {
        this.dropUnparkedBridgeCall(turn, id);
      }
      for (const id of turn.parked) {
        this.pending.abandonById(id);
      }
    };

    turn.done = this.proc.prompt(sessionId, blocks).then(
      (result) => {
        try {
          cleanupOnSettle();
        } finally {
          turn.settled = { result };
        }
      },
      (error) => {
        try {
          cleanupOnSettle();
        } finally {
          turn.settled = { error };
        }
      },
    );

    void turn.done.finally(() => {
      unsubscribe();
      this.deps.statusHub.tracer.flushCoalesced(this.sessionKey);
      if (this.turn === turn) {
        this.activity = "idle";
        this.publishStatus();
      }
      turn.signal.fire();
    });

    return turn;
  }

  cancelTurn(): void {
    const turn = this.turn;
    if (!turn) return;
    if (this.agySessionId) this.proc.cancel(this.agySessionId);
    this.pending.rejectAll(CANCELLED_TEXT);
    turn.signal.fire();
  }

  async dispose(): Promise<void> {
    this.dead = true;
    this.cancelTurn();
    await this.closeCurrentAgySession().catch(() => {});
    await this.proc.dispose().catch(() => {});
    await this.bridge?.close().catch(() => {});
  }
}
