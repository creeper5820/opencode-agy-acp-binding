import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import {
  AGY_MAIN_AGENT,
  CLOSE_TIMEOUT_MS,
  CONTROL_TIMEOUT_MS,
  HANDOVER_TIMEOUT_MS,
  IDLE_TIMEOUT_MS,
  MODE_CONFIG_ID,
  MODEL_CONFIG_ID,
  PLUGIN_ID,
  STARTUP_TIMEOUT_MS,
  THOUGHT_LEVEL_CONFIG_ID,
} from "../shared/constants.js";
import type {
  AcpConfigOption,
  AcpContentBlock,
  AcpInitializeResult,
  AcpModelInfo,
  AcpPermissionRequest,
  AcpPermissionResponse,
  AcpPromptCapabilities,
  AcpSessionUpdate,
  AcpTierInfo,
  PromptResult,
} from "../shared/types.js";
import { JsonRpcConnection, type JsonRpcWireEvent } from "./json-rpc.js";

export interface AgySessionOpenParams {
  cwd: string;
  systemPromptAppend?: string;
  modelId?: string;
  baseModelId?: string;
  thoughtLevel?: string;
}

export interface AgySessionOpenResult {
  sessionId: string;
  models: AcpModelInfo[];
  currentModelId?: string;
  configOptions: AcpConfigOption[];
  tier?: AcpTierInfo;
}

export interface AgyProcessStartOptions {
  binaryPath: string;
  args?: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  idleTimeoutMs?: number;
  controlTimeoutMs?: number;
  closeTimeoutMs?: number;
  startupTimeoutMs?: number;
  onWire?: (event: JsonRpcWireEvent) => void;
  onStderr?: (chunk: string) => void;
}

function fitPromptBlocks(blocks: AcpContentBlock[], caps?: AcpPromptCapabilities): AcpContentBlock[] {
  return blocks.map((b) => {
    if (b.type === "image" && caps?.image === false) {
      return { type: "text", text: `[image omitted: ${b.mimeType} not supported by this agy version]` };
    }
    if (b.type === "audio" && caps?.audio === false) {
      return { type: "text", text: `[audio omitted: ${b.mimeType} not supported by this agy version]` };
    }
    return b;
  });
}

function buildSessionParams(p: AgySessionOpenParams): Record<string, unknown> {
  const params: Record<string, unknown> = {
    cwd: p.cwd,
    mcpServers: [],
  };
  if (p.systemPromptAppend) {
    params._meta = {
      antigravity: {
        systemPrompt: { append: p.systemPromptAppend },
      },
    };
  }
  return params;
}

function parseTier(meta: unknown): AcpTierInfo | undefined {
  if (!meta || typeof meta !== "object") return undefined;
  const agy = (meta as { antigravity?: unknown }).antigravity;
  if (!agy || typeof agy !== "object") return undefined;
  const tier = (agy as { tier?: unknown }).tier;
  if (!tier || typeof tier !== "object") return undefined;
  const rec = tier as { name?: unknown; id?: unknown; upgradeUri?: unknown };
  if (typeof rec.name !== "string" || !rec.name) return undefined;
  return {
    name: rec.name,
    ...(typeof rec.id === "string" && rec.id ? { id: rec.id } : {}),
    ...(typeof rec.upgradeUri === "string" && rec.upgradeUri ? { upgradeUri: rec.upgradeUri } : {}),
  };
}

export class AgyAcpProcess {
  readonly initializeResult: AcpInitializeResult;
  readonly exited: Promise<void>;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly conn: JsonRpcConnection;
  private readonly controlTimeoutMs: number;
  private readonly closeTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly updateHandlers = new Map<string, Set<(update: AcpSessionUpdate) => void>>();
  private permissionHandler?: (
    req: AcpPermissionRequest,
  ) => AcpPermissionResponse | Promise<AcpPermissionResponse>;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private inflightPrompts = 0;
  private disposePromise?: Promise<void>;
  private dead = false;
  stderrTail = "";

  private constructor(
    child: ChildProcessWithoutNullStreams,
    conn: JsonRpcConnection,
    initializeResult: AcpInitializeResult,
    opts: { controlTimeoutMs: number; closeTimeoutMs: number; idleTimeoutMs: number },
  ) {
    this.child = child;
    this.conn = conn;
    this.initializeResult = initializeResult;
    this.controlTimeoutMs = opts.controlTimeoutMs;
    this.closeTimeoutMs = opts.closeTimeoutMs;
    this.idleTimeoutMs = opts.idleTimeoutMs;

    this.exited = new Promise<void>((resolve) => {
      const done = () => {
        this.dead = true;
        if (this.idleTimer) clearTimeout(this.idleTimer);
        resolve();
      };
      child.once("exit", done);
      child.once("error", done);
    });

    conn.onNotification("session/update", (params: { sessionId?: string; update?: AcpSessionUpdate }) => {
      this.touch();
      if (!params?.sessionId || !params.update) return;
      const handlers = this.updateHandlers.get(params.sessionId);
      if (!handlers) return;
      for (const handler of [...handlers]) {
        try {
          handler(params.update);
        } catch {
          // isolate subscriber failures
        }
      }
    });

    conn.onRequest("session/request_permission", async (params: AcpPermissionRequest) => {
      this.touch();
      if (this.permissionHandler) {
        return await this.permissionHandler(params);
      }
      return { outcome: { outcome: "cancelled" } } satisfies AcpPermissionResponse;
    });

    // Compatibility with older ACP method casing
    conn.onRequest("requestPermission", async (params: AcpPermissionRequest) => {
      this.touch();
      if (this.permissionHandler) {
        return await this.permissionHandler(params);
      }
      return { outcome: { outcome: "cancelled" } } satisfies AcpPermissionResponse;
    });

    this.touch();
  }

  get isDead(): boolean {
    return this.dead || this.conn.isClosed;
  }

  get supportsFork(): boolean {
    const caps = this.initializeResult.agentCapabilities;
    return Boolean(caps?.sessionCapabilities?.fork);
  }

  static async start(opts: AgyProcessStartOptions): Promise<AgyAcpProcess> {
    const args = opts.args ?? ["acp", "--agent", AGY_MAIN_AGENT];
    const child = spawn(opts.binaryPath, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const conn = new JsonRpcConnection(child.stdout, child.stdin, opts.onWire);
    let stderrTail = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderrTail = `${stderrTail}${chunk}`.slice(-4096);
      opts.onStderr?.(chunk);
    });

    const spawnErr = new Promise<never>((_, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        reject(
          new Error(
            `agy process exited early (code=${code ?? "null"}, signal=${signal ?? "null"})${stderrTail.trim() ? `: ${stderrTail.trim()}` : ""}`,
          ),
        );
      });
    });

    try {
      const initResult = (await Promise.race([
        conn.request<AcpInitializeResult>(
          "initialize",
          {
            protocolVersion: 1,
            clientCapabilities: {},
            clientInfo: { name: PLUGIN_ID, version: "0.1.0" },
          },
          { timeoutMs: opts.startupTimeoutMs ?? STARTUP_TIMEOUT_MS },
        ),
        spawnErr,
      ])) as AcpInitializeResult;

      const proc = new AgyAcpProcess(child, conn, initResult ?? {}, {
        controlTimeoutMs: opts.controlTimeoutMs ?? CONTROL_TIMEOUT_MS,
        closeTimeoutMs: opts.closeTimeoutMs ?? CLOSE_TIMEOUT_MS,
        idleTimeoutMs: opts.idleTimeoutMs ?? IDLE_TIMEOUT_MS,
      });
      proc.stderrTail = stderrTail;
      child.stderr.on("data", (chunk: string) => {
        proc.stderrTail = `${proc.stderrTail}${chunk}`.slice(-4096);
      });
      return proc;
    } catch (error) {
      conn.close(error instanceof Error ? error : new Error(String(error)));
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      throw error;
    }
  }

  private touch(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.dead || this.idleTimeoutMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.inflightPrompts === 0) {
        void this.dispose();
      } else {
        this.touch();
      }
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private async rpc<T = any>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    this.touch();
    try {
      return await this.conn.request<T>(method, params, timeoutMs === undefined ? {} : { timeoutMs });
    } finally {
      this.touch();
    }
  }

  async newSession(p: AgySessionOpenParams): Promise<AgySessionOpenResult> {
    const res = await this.rpc<any>("session/new", buildSessionParams(p), this.controlTimeoutMs);
    return this.applyInitialSelections(res.sessionId, res, p);
  }

  async resumeSession(sessionId: string, p: AgySessionOpenParams): Promise<AgySessionOpenResult> {
    const res = await this.rpc<any>(
      "session/resume",
      { sessionId, ...buildSessionParams(p) },
      this.controlTimeoutMs,
    );
    return this.applyInitialSelections(sessionId, res ?? {}, p);
  }

  async forkSession(sourceSessionId: string, p: AgySessionOpenParams): Promise<AgySessionOpenResult> {
    const res = await this.rpc<any>(
      "session/fork",
      { sessionId: sourceSessionId, ...buildSessionParams(p) },
      this.controlTimeoutMs,
    );
    if (typeof res?.sessionId !== "string" || res.sessionId.length === 0) {
      throw new Error("agy session/fork returned no sessionId");
    }
    return this.applyInitialSelections(res.sessionId, res, p);
  }

  async setModel(sessionId: string, modelId: string): Promise<void> {
    await this.rpc("session/set_model", { sessionId, modelId }, this.controlTimeoutMs);
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<AcpConfigOption[]> {
    const res = await this.rpc<{ configOptions?: AcpConfigOption[] }>(
      "session/set_config_option",
      { sessionId, configId, value },
      this.controlTimeoutMs,
    );
    return Array.isArray(res?.configOptions) ? res.configOptions : [];
  }

  async applyModelAndThought(
    sessionId: string,
    target: { rawModelId?: string; baseModelId?: string; thoughtLevel?: string },
  ): Promise<void> {
    if (target.rawModelId) {
      try {
        await this.setModel(sessionId, target.rawModelId);
        return;
      } catch (error) {
        if (!target.baseModelId) throw error;
      }
    }
    if (target.baseModelId) {
      await this.setConfigOption(sessionId, MODEL_CONFIG_ID, target.baseModelId);
    }
    if (target.thoughtLevel) {
      await this.setConfigOption(sessionId, THOUGHT_LEVEL_CONFIG_ID, target.thoughtLevel);
    }
  }

  private async applyInitialSelections(
    sessionId: string,
    res: any,
    p: AgySessionOpenParams,
  ): Promise<AgySessionOpenResult> {
    const models: AcpModelInfo[] = Array.isArray(res?.models?.availableModels)
      ? res.models.availableModels
      : [];
    let currentModelId: string | undefined = res?.models?.currentModelId;
    const configOptions: AcpConfigOption[] = Array.isArray(res?.configOptions) ? res.configOptions : [];

    if ((p.modelId && p.modelId !== currentModelId) || p.baseModelId || p.thoughtLevel) {
      await this.applyModelAndThought(sessionId, {
        rawModelId: p.modelId,
        baseModelId: p.baseModelId,
        thoughtLevel: p.thoughtLevel,
      });
      if (p.modelId) currentModelId = p.modelId;
    }

    // Always pin agy's internal mode to "default" so agy never bypasses permission checks.
    const configMode = configOptions.find((o) => o?.id === MODE_CONFIG_ID)?.currentValue;
    const currentMode = res?.modes?.currentModeId ?? configMode;
    if (currentMode !== undefined && currentMode !== "default") {
      await this.setConfigOption(sessionId, MODE_CONFIG_ID, "default");
    }

    return {
      sessionId,
      models,
      currentModelId,
      configOptions,
      tier: parseTier(res?._meta),
    };
  }

  async prompt(sessionId: string, blocks: AcpContentBlock[]): Promise<PromptResult> {
    this.inflightPrompts++;
    try {
      const fitted = fitPromptBlocks(blocks, this.initializeResult.agentCapabilities?.promptCapabilities);
      const res = await this.rpc<{ stopReason: string; usage?: PromptResult["usage"] }>("session/prompt", {
        sessionId,
        prompt: fitted,
      });
      return { stopReason: res.stopReason, usage: res.usage };
    } finally {
      this.inflightPrompts--;
    }
  }

  cancel(sessionId: string): void {
    this.touch();
    this.conn.notify("session/cancel", { sessionId });
  }

  async closeSession(sessionId: string): Promise<void> {
    this.updateHandlers.delete(sessionId);
    if (this.isDead) return;
    try {
      await this.rpc("session/close", { sessionId }, this.closeTimeoutMs);
    } catch {
      // best effort
    }
  }

  onUpdate(sessionId: string, handler: (update: AcpSessionUpdate) => void): () => void {
    let set = this.updateHandlers.get(sessionId);
    if (!set) {
      set = new Set();
      this.updateHandlers.set(sessionId, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }

  onPermissionRequest(
    handler: (req: AcpPermissionRequest) => AcpPermissionResponse | Promise<AcpPermissionResponse>,
  ): void {
    this.permissionHandler = handler;
  }

  dispose(): Promise<void> {
    this.disposePromise ??= this.doDispose();
    return this.disposePromise;
  }

  private async doDispose(): Promise<void> {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.conn.close();
    if (!this.dead) {
      try {
        this.child.stdin.end();
      } catch {
        // ignore
      }
      try {
        this.child.kill("SIGTERM");
      } catch {
        // ignore
      }
      await Promise.race([
        this.exited,
        new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            try {
              this.child.kill("SIGKILL");
            } catch {
              // ignore
            }
            resolve();
          }, 1_500);
          timer.unref?.();
        }),
      ]);
    }
  }
}

export interface PoolEntry {
  readonly dead: boolean;
  readonly fingerprint: string;
  dispose(): Promise<void>;
}

export class AgyProcessPool<T extends PoolEntry> {
  private readonly entries = new Map<string, T>();
  private readonly pending = new Map<string, Promise<T>>();

  get(key: string): T | undefined {
    return this.entries.get(key);
  }

  size(): number {
    return this.entries.size;
  }

  async acquire(key: string, fingerprint: string, create: () => Promise<T>): Promise<T> {
    const existing = this.entries.get(key);
    if (existing && !existing.dead && existing.fingerprint === fingerprint) {
      return existing;
    }
    if (existing) {
      this.entries.delete(key);
      await existing.dispose().catch(() => {});
    }
    const inflight = this.pending.get(key);
    if (inflight) {
      const candidate = await inflight;
      if (!candidate.dead && candidate.fingerprint === fingerprint) {
        return candidate;
      }
    }
    const promise = create();
    this.pending.set(key, promise);
    try {
      const created = await promise;
      this.entries.set(key, created);
      return created;
    } finally {
      if (this.pending.get(key) === promise) {
        this.pending.delete(key);
      }
    }
  }

  async release(key: string): Promise<void> {
    const existing = this.entries.get(key);
    this.entries.delete(key);
    if (existing) {
      await existing.dispose().catch(() => {});
    }
  }

  async disposeAll(): Promise<void> {
    const values = [...this.entries.values()];
    this.entries.clear();
    await Promise.all(values.map((entry) => entry.dispose().catch(() => {})));
  }
}

export interface PoolAttachment<T extends PoolEntry> {
  readonly pool: AgyProcessPool<T>;
  detach(immediate?: boolean): Promise<void>;
}

export class AgyProcessPoolRegistry<T extends PoolEntry> {
  readonly pool = new AgyProcessPool<T>();
  private readonly handoverMs: number;
  private owners = 0;
  private handoverTimer?: ReturnType<typeof setTimeout>;
  private activeDispose?: Promise<void>;

  constructor(handoverMs = HANDOVER_TIMEOUT_MS) {
    this.handoverMs = handoverMs;
  }

  attach(): PoolAttachment<T> {
    this.owners++;
    if (this.handoverTimer) {
      clearTimeout(this.handoverTimer);
      this.handoverTimer = undefined;
    }
    let detached = false;
    return {
      pool: this.pool,
      detach: async (immediate = false) => {
        if (detached) return;
        detached = true;
        this.owners = Math.max(0, this.owners - 1);
        if (this.owners > 0) return;
        if (immediate) {
          await this.disposePool();
          return;
        }
        this.handoverTimer = setTimeout(() => {
          this.handoverTimer = undefined;
          if (this.owners === 0) void this.disposePool();
        }, this.handoverMs);
        this.handoverTimer.unref?.();
      },
    };
  }

  private disposePool(): Promise<void> {
    this.activeDispose ??= this.pool.disposeAll().finally(() => {
      this.activeDispose = undefined;
    });
    return this.activeDispose;
  }
}
