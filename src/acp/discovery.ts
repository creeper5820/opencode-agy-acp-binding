import { DISCOVERY_TIMEOUT_MS, MODEL_CONFIG_ID } from "../shared/constants.js";
import type { AcpBaseModelOption, AcpConfigOption, AcpModelInfo, AcpTierInfo } from "../shared/types.js";
import { queryAgyModels } from "./binary.js";
import type { JsonRpcWireEvent } from "./json-rpc.js";
import { AgyAcpProcess } from "./process.js";

export interface AgyDiscoveryResult {
  availableModels: AcpModelInfo[];
  baseModels: AcpBaseModelOption[];
  tier?: AcpTierInfo;
  contextLimit?: number;
  source: "acp" | "cli";
}

export interface DiscoverAgyOptions {
  agyPath: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  agentName?: string;
  timeoutMs?: number;
  onWire?: (event: JsonRpcWireEvent) => void;
}

export function extractBaseModelOptions(configOptions: readonly AcpConfigOption[]): AcpBaseModelOption[] {
  const modelOpt = configOptions.find((o) => o.id === MODEL_CONFIG_ID);
  if (!modelOpt || !Array.isArray(modelOpt.options)) return [];
  const out: AcpBaseModelOption[] = [];
  const seen = new Set<string>();
  for (const item of modelOpt.options) {
    if (typeof item.value !== "string" || !item.value || seen.has(item.value)) continue;
    seen.add(item.value);
    out.push({
      value: item.value,
      name: typeof item.name === "string" && item.name ? item.name : item.value,
    });
  }
  return out;
}

/**
 * Runs a lightweight zero-prompt ACP handshake (`initialize` -> `session/new` -> `session/close`)
 * to retrieve canonical base models, all composite model/thought-level IDs, subscription tier,
 * and context window size in a single shot. Falls back to `agy --output-format stream-json models`
 * when ACP discovery fails.
 */
export async function discoverAgyMetadata(opts: DiscoverAgyOptions): Promise<AgyDiscoveryResult> {
  const env = opts.env ?? process.env;
  const timeoutMs = opts.timeoutMs ?? DISCOVERY_TIMEOUT_MS;
  let proc: AgyAcpProcess | undefined;
  let contextLimit: number | undefined;
  try {
    const args = opts.agentName ? ["acp", "--agent", opts.agentName] : ["acp"];
    proc = await AgyAcpProcess.start({
      binaryPath: opts.agyPath,
      args,
      cwd: opts.cwd,
      env,
      startupTimeoutMs: timeoutMs,
      controlTimeoutMs: timeoutMs,
      closeTimeoutMs: 1_500,
      idleTimeoutMs: 0,
      onWire: opts.onWire,
    });

    const opened = await proc.newSession({ cwd: opts.cwd });
    const unsub = proc.onUpdate(opened.sessionId, (update) => {
      if (update.sessionUpdate === "usage_update" && typeof update.size === "number" && update.size > 0) {
        contextLimit = Math.trunc(update.size);
      }
    });
    // Wait briefly (non-blocking) for any immediate usage_update emitted right after session/new
    await new Promise((resolve) => setTimeout(resolve, 60));
    unsub();

    void proc.closeSession(opened.sessionId);
    const baseModels = extractBaseModelOptions(opened.configOptions);

    if (opened.models.length > 0) {
      return {
        availableModels: opened.models,
        baseModels,
        tier: opened.tier,
        contextLimit,
        source: "acp",
      };
    }
  } catch {
    // Fall back to CLI models command below
  } finally {
    await proc?.dispose().catch(() => {});
  }

  const cli = await queryAgyModels(opts.agyPath, env);
  if (!cli.recognized) {
    throw new Error("Could not discover models from agy (both ACP and CLI returned unrecognized output)");
  }
  return {
    availableModels: cli.models,
    baseModels: [],
    source: "cli",
  };
}
