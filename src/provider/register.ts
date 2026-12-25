import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Model, type Plugin, Provider } from "@opencode/plugin";
import { probeAgy, queryLoginStatus } from "../acp/binary.js";
import { discoverAgyMetadata } from "../acp/discovery.js";
import { createAgyPluginInstaller } from "../acp/plugin-installer.js";
import { DiskCatalogCache } from "../core/catalog/cache.js";
import { CatalogService } from "../core/catalog/service.js";
import {
  extractSystemEntries,
  flagContextToolErrors,
  stripDuplicateSystemInstructions,
} from "../core/meta/system-splitter.js";
import {
  MemorySessionStore,
  StorageSessionStore,
  snapshotFromSessionRecord,
} from "../core/sync/anchor-store.js";
import {
  AGENT_HEADER,
  AGY_MODEL_HEADER,
  AGY_PLUGIN_NAME,
  AGY_SIDE_AGENT,
  DEFAULT_CONTEXT_LIMIT,
  DEFAULT_OUTPUT_LIMIT,
  FORK_HEADER,
  KIND_HEADER,
  MCP_SOFT_TIMEOUT_MS,
  MIN_TOOL_TIMEOUT_MS,
  NONCE_HEADER,
  PROVIDER_ID,
  PROVIDER_NAME,
  SESSION_HEADER,
  THOUGHT_LEVEL_HEADER,
  TOOL_TIMEOUT_ENV,
  USAGE_POLL_INTERVAL_MS,
} from "../shared/constants.js";
import { sanitizeJsonObject } from "../shared/json.js";
import { BindingRpc } from "../shared/rpc.js";
import type { BridgeToolDef, CatalogModelEntry } from "../shared/types.js";
import { AgyBindingLanguageModel, type AgyLanguageModelDeps } from "./language-model.js";
import { getSharedBindingRuntime } from "./runtime.js";
import { lockSession } from "./session-lock.js";

type ServerContext = Parameters<Plugin.Plugin["setup"]>[0];

export const defaultPoolRegistry = getSharedBindingRuntime().poolRegistry;

function placeholderPackageUrl(base = import.meta.url): string {
  const jsUrl = new URL("./sdk-placeholder.js", base);
  if (existsSync(fileURLToPath(jsUrl))) return `aisdk:${jsUrl.href}`;
  const providerJs = new URL("./provider/sdk-placeholder.js", base);
  if (existsSync(fileURLToPath(providerJs))) return `aisdk:${providerJs.href}`;
  return `aisdk:${new URL("./sdk-placeholder.ts", base).href}`;
}

function resolveSoftTimeoutMs(options: Record<string, unknown> | undefined, env: NodeJS.ProcessEnv): number {
  const parse = (raw: unknown): number | undefined => {
    const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN;
    if (!Number.isFinite(n) || n <= 0) return undefined;
    return Math.max(MIN_TOOL_TIMEOUT_MS, Math.min(MCP_SOFT_TIMEOUT_MS, Math.trunc(n)));
  };
  return parse(options?.toolTimeout) ?? parse(env[TOOL_TIMEOUT_ENV]) ?? MCP_SOFT_TIMEOUT_MS;
}

function toOpenCodeModelInfo(entry: CatalogModelEntry): Model.Info {
  const providerID = Provider.ID.make(PROVIDER_ID);
  const modelID = Model.ID.make(entry.id);
  const base = Model.Info.default(providerID, modelID);
  const contextLimit = entry.contextLimit ?? DEFAULT_CONTEXT_LIMIT;

  const variants = entry.variants.map((v) => ({
    id: Model.VariantID.make(v.id),
    headers: {
      [AGY_MODEL_HEADER]: v.rawModelId,
      [THOUGHT_LEVEL_HEADER]: v.id,
    },
    settings: {
      thoughtLevel: v.id,
      agyModelId: v.rawModelId,
    },
  }));

  return {
    ...base,
    id: modelID,
    modelID,
    providerID,
    name: entry.name,
    family: Model.Family.make(entry.family),
    capabilities: {
      ...base.capabilities,
      tools: true,
      temperature: false,
      input: ["text", "image", "audio", "video", "pdf"],
      output: ["text"],
    },
    limit: {
      context: contextLimit,
      input: contextLimit,
      output: DEFAULT_OUTPUT_LIMIT,
    },
    variants,
    ...(entry.defaultVariant
      ? {
          experimental: {
            defaultVariant: Model.VariantID.make(entry.defaultVariant),
          },
        }
      : {}),
    status: entry.hidden ? "deprecated" : "active",
    enabled: true,
  };
}

function buildProviderInfo(pkgUrl: string): Provider.Info {
  const providerID = Provider.ID.make(PROVIDER_ID);
  const empty = Provider.Info.empty(providerID);
  return {
    ...empty,
    id: providerID,
    name: PROVIDER_NAME,
    package: pkgUrl,
    activation: "enabled",
    settings: {
      ...empty.settings,
      cache: {
        ...empty.settings?.cache,
        warming: false,
      },
    },
  };
}

function log(level: "info" | "warn", msg: string): void {
  console[level](`[${PROVIDER_ID}] ${msg}`);
}

export async function registerAgyBindingPlugin(ctx: ServerContext): Promise<() => Promise<void>> {
  // Skip remote workspace instances (agy is a local CLI process)
  if (ctx.location?.workspaceID) {
    return async () => {};
  }

  const env = process.env;
  const cwd = ctx.location?.directory ?? process.cwd();
  const disposables: Array<() => Promise<void> | void> = [];
  const disposeAc = new AbortController();
  let disposed = false;

  const runtime = getSharedBindingRuntime(env);
  const { tracer, statusHub, capturedContexts, latestNonceBySession, knownToolsRegistry } = runtime;
  const poolAttachment = runtime.poolRegistry.attach();
  const store = ctx.storage ? new StorageSessionStore(ctx.storage) : new MemorySessionStore();

  let agyPath = "agy";
  let pluginInstalled = false;
  let ensurePluginFn: () => Promise<void> = async () => {
    throw new Error("Antigravity CLI (agy) is not ready yet");
  };

  // Per-session metadata caches
  const sessionCwds = new Map<string, string>();
  const sessionForks = new Map<string, string | null>();

  // Keep captured context map bounded
  const pruneCapturedContexts = () => {
    const cutoff = Date.now() - 120_000;
    for (const [k, v] of capturedContexts) {
      if (v.capturedAt < cutoff) capturedContexts.delete(k);
    }
  };

  const catalog = new CatalogService({
    cache: new DiskCatalogCache(),
    log,
    onChanged: (snapshot, modelsChanged) => {
      statusHub.setCatalog(snapshot);
      if (modelsChanged && !disposed) {
        void ctx.provider.reload().catch((err) => {
          log("warn", `provider reload failed: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
    },
  });

  // Step 1: Probe agy binary + read CLI login status (fast, never handles OAuth itself)
  const probe = await probeAgy(env);
  if (probe.status === "ready") {
    agyPath = probe.path;
    ensurePluginFn = createAgyPluginInstaller({
      agyPath,
      onInstalled: (status) => {
        pluginInstalled = true;
        statusHub.emitAlert({
          level: "info",
          title: "Antigravity Bridge Ready",
          message: `agy plugin "${AGY_PLUGIN_NAME}" ${status}.`,
        });
      },
    });
    const account = await queryLoginStatus(agyPath, env, probe.version);
    statusHub.setAccount(account);
  } else if (probe.status === "missing") {
    statusHub.setAccount({
      state: "missing_binary",
      identity: "missing",
      message: 'Antigravity CLI ("agy") not found in PATH. Install agy and run "agy login".',
    });
  } else if (probe.status === "too_old") {
    statusHub.setAccount({
      state: "too_old",
      identity: "too-old",
      agyVersion: probe.version,
      message: `agy ${probe.version} is too old. Upgrade agy CLI to continue.`,
    });
  } else {
    statusHub.setAccount({
      state: "unknown",
      identity: "default",
      message: probe.error,
    });
  }

  // Step 2: Hydrate persisted disk cache immediately so `opencode models` works right away!
  const initialIdentity = statusHub.getAccount().identity;
  await catalog.hydrateFromCache(initialIdentity);

  // Step 3: Register Provider + dynamic models transform
  const pkgUrl = placeholderPackageUrl();
  const providerReg = await ctx.provider.transform((editor) => {
    const models = catalog.listModels().map(toOpenCodeModelInfo);
    editor.add({
      info: buildProviderInfo(pkgUrl),
      models,
    });
  });
  disposables.push(() => providerReg.dispose());

  // Step 4: Background single-flight discovery (models + tier + quota)
  const runLiveDiscovery = async (forceUsage = false) => {
    if (disposed) return;
    if (probe.status !== "ready") {
      catalog.markInitialUnavailable(statusHub.getAccount().message ?? "agy CLI unavailable");
      return;
    }

    const account = await queryLoginStatus(agyPath, env, probe.version);
    statusHub.setAccount(account);

    if (account.state === "logged_out") {
      catalog.markInitialUnavailable('Not signed in. Run "agy login" in a terminal, then refresh.');
      statusHub.setQuota({
        status: "error",
        groups: [],
        error: 'Not signed in. Run "agy login" in a terminal.',
        updatedAt: Date.now(),
      });
      return;
    }

    void catalog.refresh(account.identity, async () => {
      const discovered = await discoverAgyMetadata({
        agyPath,
        cwd,
        env,
        agentName: pluginInstalled ? AGY_SIDE_AGENT : undefined,
        onWire: (ev) => {
          tracer.recordAcp({
            sessionID: "__discovery__",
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
      return {
        availableModels: discovered.availableModels,
        baseModels: discovered.baseModels,
        tier: discovered.tier,
        contextLimit: discovered.contextLimit,
      };
    });

    void statusHub.refreshQuota(agyPath, env, forceUsage);
  };

  void runLiveDiscovery(true);

  const quotaTimer = setInterval(() => {
    if (!disposed && probe.status === "ready") {
      void statusHub.refreshQuota(agyPath, env, false);
    }
  }, USAGE_POLL_INTERVAL_MS);
  quotaTimer.unref?.();
  disposables.push(() => clearInterval(quotaTimer));

  // Step 5: Shared dependencies for LanguageModelV3
  const resolveSessionInfo = async (sessionID: string): Promise<void> => {
    if (sessionCwds.has(sessionID) && sessionForks.has(sessionID)) return;
    try {
      const info = await ctx.session.get({ sessionID: sessionID as any });
      const dir = (info as any)?.location?.directory;
      if (typeof dir === "string" && dir.length > 0 && !sessionCwds.has(sessionID)) {
        sessionCwds.set(sessionID, dir);
      }
      const parentID = (info as any)?.fork?.sessionID;
      if (typeof parentID === "string" && parentID.length > 0 && parentID !== sessionID) {
        sessionForks.set(sessionID, parentID);
      } else {
        sessionForks.set(sessionID, null);
      }
    } catch {
      // ignore lookup failures
    }
  };

  const baseDeps: AgyLanguageModelDeps = {
    agyPath: () => agyPath,
    env,
    ensurePlugin: () => ensurePluginFn(),
    catalog,
    statusHub,
    pool: poolAttachment.pool,
    store,
    cwd,
    resolveCwd: async (sessionId) => {
      await resolveSessionInfo(sessionId);
      return sessionCwds.get(sessionId);
    },
    accountIdentity: () => statusHub.getAccount().identity,
    consumeCapturedContext: (nonce) => {
      const found = capturedContexts.get(nonce);
      if (found) capturedContexts.delete(nonce);
      return found;
    },
    getKnownToolsCatalog: () => [...knownToolsRegistry.values()],
    onTurnFinished: () => {
      if (!disposed && probe.status === "ready") {
        void statusHub.refreshQuota(agyPath, env, false);
      }
    },
    log,
  };

  // Step 6: Hook AI SDK to supply AgyBindingLanguageModel
  const sdkHookReg = await ctx.aisdk.hook(
    "sdk",
    (event) => {
      if (event.model.providerID !== PROVIDER_ID) return;
      const softTimeoutMs = resolveSoftTimeoutMs(event.options, env);
      const modelDeps: AgyLanguageModelDeps = { ...baseDeps, softTimeoutMs };
      event.sdk = {
        languageModel: (modelId: string) => new AgyBindingLanguageModel(modelId, modelDeps),
      };
    },
    { providerID: PROVIDER_ID },
  );
  disposables.push(() => sdkHookReg.dispose());

  // Flush any cached AI SDK instance held by OpenCode from a prior plugin load
  if (!disposed) {
    void ctx.provider.reload().catch((err) => {
      log("warn", `initial provider reload failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  // Step 7: Hook session context -> capture structured agent, systemEntries, tools, error flags
  const contextHookReg = await ctx.session.hook(
    "context",
    (ev) => {
      if (ev.model.providerID !== PROVIDER_ID) return;

      if (Array.isArray(ev.messages)) {
        ev.messages = flagContextToolErrors(ev.messages, PROVIDER_ID);
      }
      if (Array.isArray(ev.system)) {
        ev.system = stripDuplicateSystemInstructions(ev.system);
      }

      const toolsList: BridgeToolDef[] = [];
      for (const [name, def] of Object.entries(ev.tools ?? {})) {
        const toolDef: BridgeToolDef = {
          name,
          description: def.description,
          inputSchema: (def.input ?? { type: "object", properties: {} }) as Record<string, unknown>,
        };
        toolsList.push(toolDef);
        knownToolsRegistry.set(name, toolDef);
      }

      const nonce = randomUUID();
      pruneCapturedContexts();
      capturedContexts.set(nonce, {
        agent: String(ev.agent || "default"),
        systemEntries: extractSystemEntries(ev.system ?? []),
        tools: toolsList,
        activeToolNames: toolsList.map((t) => t.name),
        variant: ev.model.variant,
        capturedAt: Date.now(),
      });
      latestNonceBySession.set(ev.sessionID, nonce);
    },
    { providerID: PROVIDER_ID },
  );
  disposables.push(() => contextHookReg.dispose());

  // Step 8: Hook model.request -> attach session/kind/fork/nonce/variant/agent headers
  const reqHookReg = await ctx.session.hook(
    "model.request",
    async (ev) => {
      if (ev.model.providerID !== PROVIDER_ID) return;
      ev.headers = ev.headers ?? {};
      ev.headers[SESSION_HEADER] = ev.sessionID;
      ev.headers[KIND_HEADER] = ev.kind;
      ev.headers[AGENT_HEADER] = String(ev.agent || "default");
      if (ev.model.variant) {
        ev.headers[THOUGHT_LEVEL_HEADER] = ev.model.variant;
      }
      if (ev.kind === "primary") {
        const nonce = latestNonceBySession.get(ev.sessionID);
        if (nonce) {
          ev.headers[NONCE_HEADER] = nonce;
          latestNonceBySession.delete(ev.sessionID);
        }
        await resolveSessionInfo(ev.sessionID);
        const forkSource = sessionForks.get(ev.sessionID);
        if (forkSource) ev.headers[FORK_HEADER] = forkSource;
      }
    },
    { providerID: PROVIDER_ID },
  );
  disposables.push(() => reqHookReg.dispose());

  // Step 9: Disable automatic OpenCode retry (agy manages API retries internally)
  const retryHookReg = await ctx.session.hook(
    "retry",
    (ev) => {
      if (ev.model.providerID !== PROVIDER_ID) return;
      ev.decision = { retry: false };
    },
    { providerID: PROVIDER_ID },
  );
  disposables.push(() => retryHookReg.dispose());

  // Step 10: Release idle child subagent sessions promptly
  try {
    const idleReg = await ctx.session.hook("experimental.idle", async (ev) => {
      if (disposed || (ev.background?.length ?? 0) > 0) return;
      const live = poolAttachment.pool.get(ev.sessionID);
      if (!live || live.busy || live.turn) return;
      const info = await ctx.session.get({ sessionID: ev.sessionID }).catch(() => undefined);
      if (!(info as any)?.parentID || disposed) return;
      const release = await lockSession(poolAttachment.pool, ev.sessionID, disposeAc.signal);
      if (!release) return;
      try {
        const current = poolAttachment.pool.get(ev.sessionID);
        if (current === live && !current.busy && !current.turn) {
          await poolAttachment.pool.release(ev.sessionID);
        }
      } finally {
        release();
      }
    });
    disposables.push(() => idleReg.dispose());
  } catch {
    // experimental.idle optional
  }

  // Step 11: Register RPC server for TUI Antigravity panel & Protocol Wire Inspector
  const rpcReg = await ctx.rpc.register(BindingRpc, {
    getStatus: async (input) => {
      const req = input as { sessionID?: string };
      if (req?.sessionID) {
        const live = poolAttachment.pool.get(req.sessionID);
        if (live && !live.dead && live.agySessionId) {
          statusHub.seedSession(live.buildSnapshot(), true);
        } else {
          const saved = await store.get(req.sessionID).catch(() => undefined);
          if (saved) {
            statusHub.seedSession(snapshotFromSessionRecord(req.sessionID, saved));
          }
        }
      }
      return sanitizeJsonObject(statusHub.getSnapshot(req?.sessionID));
    },
    getTrace: async (input) => {
      const req = input as {
        sessionID?: string;
        afterSeq?: number;
        limit?: number;
        channel?: string;
      };
      if (req?.sessionID) {
        await tracer.hydrateSession(req.sessionID);
      }
      const result = tracer.getFrames(req);
      return {
        frames: result.frames.map((frame) => sanitizeJsonObject(frame)),
        latestSeq: result.latestSeq,
      };
    },
    getTraceDetail: async (input) => {
      const req = input as { seq: number };
      const detail = tracer.getDetail(req.seq);
      return detail ? { found: true, frame: sanitizeJsonObject(detail) } : { found: false };
    },
    clearTrace: async (input) => {
      const req = input as { sessionID?: string };
      tracer.clear(req?.sessionID);
      return { cleared: true };
    },
    refresh: async (input) => {
      const req = input as { scope?: "all" | "models" | "usage" };
      const scope = req?.scope ?? "all";
      if (scope === "usage") {
        if (probe.status === "ready") void statusHub.refreshQuota(agyPath, env, true);
      } else {
        void runLiveDiscovery(true);
      }
      return { started: true };
    },
  });
  disposables.push(() => rpcReg.dispose());

  const detachEmitter = statusHub.addEmitter({
    emitStatus: (snapshot) => {
      void rpcReg.events.emit("status.updated", sanitizeJsonObject(snapshot)).catch((err) => {
        log("warn", `RPC status.updated emit failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    },
    emitTrace: (event) => {
      void rpcReg.events
        .emit("trace.frame", {
          mode: event.mode,
          frame: sanitizeJsonObject(event.frame),
        })
        .catch((err) => {
          log("warn", `RPC trace.frame emit failed: ${err instanceof Error ? err.message : String(err)}`);
        });
    },
    emitAlert: (alert) => {
      void rpcReg.events.emit("alert", sanitizeJsonObject(alert)).catch((err) => {
        log("warn", `RPC alert emit failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    },
  });
  disposables.push(detachEmitter);

  // Step 12: Subscribe to session lifecycle events (delete / move / shutdown)
  if (typeof ctx.event?.subscribe === "function") {
    const stream = ctx.event.subscribe({
      types: ["session.deleted", "session.moved", "location.shutdown"] as any,
      signal: disposeAc.signal,
    });
    void (async () => {
      try {
        for await (const ev of stream) {
          if (disposed || disposeAc.signal.aborted) break;
          if (ev.type === "session.deleted") {
            const sid = (ev.data as { sessionID?: string } | undefined)?.sessionID;
            if (sid) {
              sessionCwds.delete(sid);
              sessionForks.delete(sid);
              statusHub.deleteSession(sid);
              tracer.clear(sid);
              await poolAttachment.pool.release(sid);
              await store.delete(sid).catch(() => {});
            }
          } else if (ev.type === "session.moved") {
            const data = ev.data as { sessionID?: string; directory?: string } | undefined;
            if (data?.sessionID && data.directory) {
              sessionCwds.set(data.sessionID, path.resolve(data.directory));
            }
          } else if (ev.type === "location.shutdown") {
            await poolAttachment.detach(true);
          }
        }
      } catch {
        // stream closed on dispose
      }
    })();
  }

  return async () => {
    if (disposed) return;
    disposed = true;
    disposeAc.abort();
    for (const cleanup of disposables.reverse()) {
      await Promise.resolve(cleanup()).catch(() => {});
    }
    await poolAttachment.detach(false);
  };
}
