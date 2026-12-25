import path from "node:path";
import { AgyProcessPoolRegistry } from "../acp/process.js";
import { ProtocolTracer } from "../core/tracer/protocol-tracer.js";
import { bindingDataDir } from "../shared/constants.js";
import type { BridgeToolDef } from "../shared/types.js";
import type { CapturedContextPayload } from "./language-model.js";
import type { LiveSession } from "./live-session.js";
import { StatusHub } from "./status-hub.js";

const RUNTIME_SYMBOL = Symbol.for("opencode-agy-acp-binding.runtime.v2");

export interface SharedBindingRuntime {
  readonly poolRegistry: AgyProcessPoolRegistry<LiveSession>;
  readonly tracer: ProtocolTracer;
  readonly statusHub: StatusHub;
  readonly capturedContexts: Map<string, CapturedContextPayload>;
  readonly latestNonceBySession: Map<string, string>;
  readonly knownToolsRegistry: Map<string, BridgeToolDef>;
}

/**
 * Returns the process-wide shared runtime (`poolRegistry`, `tracer`, `statusHub`,
 * and request-context handoff maps) anchored on `globalThis` via `Symbol.for`.
 *
 * Keeping these singletons shared across plugin hot-reloads and OpenCode locations
 * ensures a reused `LiveSession`, an active (or cached) `aisdk.hook`, `session.hook`,
 * and every `BindingRpc` endpoint always observe the exact same live telemetry and
 * protocol wire stream.
 */
export function getSharedBindingRuntime(env: NodeJS.ProcessEnv = process.env): SharedBindingRuntime {
  const host = globalThis as Record<PropertyKey, unknown>;
  const existing = host[RUNTIME_SYMBOL] as SharedBindingRuntime | undefined;
  if (existing) return existing;

  const tracer = new ProtocolTracer({
    persistDir: path.join(bindingDataDir(env), "traces"),
  });
  const statusHub = new StatusHub(tracer);
  const poolRegistry = new AgyProcessPoolRegistry<LiveSession>();

  const runtime: SharedBindingRuntime = {
    poolRegistry,
    tracer,
    statusHub,
    capturedContexts: new Map(),
    latestNonceBySession: new Map(),
    knownToolsRegistry: new Map(),
  };
  host[RUNTIME_SYMBOL] = runtime;
  return runtime;
}
