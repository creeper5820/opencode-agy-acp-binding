import { existsSync } from "node:fs";
import { chmod, cp, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AGY_PLUGIN_NAME, AGY_PLUGIN_VERSION, bindingDataDir } from "../shared/constants.js";
import { defaultExec, type ExecFn } from "./binary.js";

export type AgyPluginInstallStatus = "current" | "installed" | "updated";

export interface EnsureAgyPluginOptions {
  agyPath: string;
  templateDir?: string;
  dataDir?: string;
  nodePath?: string;
  launchEnv?: Record<string, string>;
  exec?: ExecFn;
}

interface InstallStamp {
  version: string;
  nodePath: string;
  dir: string;
  installedAt: number;
  launchEnv?: Record<string, string>;
}

function bridgeLaunchEnv(versions = process.versions): Record<string, string> | undefined {
  return "bun" in versions && versions.bun ? { BUN_BE_BUN: "1" } : undefined;
}

function sameEnv(a?: Record<string, string>, b?: Record<string, string>): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

export function parsePluginListState(
  stdout: string,
  name = AGY_PLUGIN_NAME,
): "enabled" | "disabled" | "missing" {
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^[-*]\s+/, "");
    if (!line.startsWith(name)) continue;
    const next = line[name.length];
    if (next !== undefined && !/[\s(]/.test(next)) continue;
    return /\bdisabled\b/i.test(line.slice(name.length)) ? "disabled" : "enabled";
  }
  return "missing";
}

export function findAgyPluginTemplateDir(fromUrl = import.meta.url): string {
  let dir = path.dirname(fileURLToPath(fromUrl));
  for (let i = 0; i < 6; i++) {
    const candidate = path.join(dir, "agy-plugin");
    if (existsSync(path.join(candidate, "plugin.json"))) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("agy-plugin template directory not found");
}

async function readStamp(file: string): Promise<InstallStamp | null> {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as Partial<InstallStamp>;
    if (
      typeof parsed.version === "string" &&
      typeof parsed.nodePath === "string" &&
      typeof parsed.dir === "string"
    ) {
      return parsed as InstallStamp;
    }
    return null;
  } catch {
    return null;
  }
}

async function materializePlugin(opts: {
  templateDir: string;
  dataDir: string;
  nodePath: string;
  version: string;
  launchEnv?: Record<string, string>;
}): Promise<string> {
  const dir = path.join(opts.dataDir, "agy-plugin", opts.version);
  await mkdir(dir, { recursive: true });
  await cp(opts.templateDir, dir, { recursive: true, force: true });
  const mcpConfig = {
    mcpServers: {
      bridge: {
        command: opts.nodePath,
        args: [path.join(dir, "bridge-proxy.mjs")],
        ...(opts.launchEnv ? { env: opts.launchEnv } : {}),
      },
    },
  };
  await writeFile(path.join(dir, "mcp_config.json"), `${JSON.stringify(mcpConfig, null, 2)}\n`);
  return dir;
}

export async function ensureAgyPlugin(
  opts: EnsureAgyPluginOptions,
): Promise<{ status: AgyPluginInstallStatus; dir: string; version: string }> {
  const dataDir = opts.dataDir ?? bindingDataDir();
  const nodePath = opts.nodePath ?? process.execPath;
  const launchEnv = opts.launchEnv ?? bridgeLaunchEnv();
  const exec = opts.exec ?? defaultExec;
  const version = AGY_PLUGIN_VERSION;
  const stampFile = path.join(dataDir, "agy-plugin", "installed.json");
  const stamp = await readStamp(stampFile);

  let pluginState: "enabled" | "disabled" | "missing" = "missing";
  try {
    const { stdout } = await exec(opts.agyPath, ["plugin", "list"]);
    pluginState = parsePluginListState(stdout, AGY_PLUGIN_NAME);
  } catch {
    pluginState = "missing";
  }

  const materialized = typeof stamp?.dir === "string" && existsSync(path.join(stamp.dir, "bridge-proxy.mjs"));
  const upToDate = Boolean(
    stamp &&
      stamp.version === version &&
      stamp.nodePath === nodePath &&
      sameEnv(stamp.launchEnv, launchEnv) &&
      materialized,
  );

  if (upToDate && pluginState === "enabled") {
    return { status: "current", dir: stamp!.dir, version };
  }

  if (upToDate && pluginState === "disabled") {
    try {
      const enabled = await exec(opts.agyPath, ["plugin", "enable", AGY_PLUGIN_NAME]);
      if (enabled.exitCode === 0) {
        return { status: "updated", dir: stamp!.dir, version };
      }
    } catch {
      // fall through to reinstall
    }
  }

  const dir = await materializePlugin({
    templateDir: opts.templateDir ?? findAgyPluginTemplateDir(),
    dataDir,
    nodePath,
    version,
    launchEnv,
  });

  if (stamp || pluginState !== "missing") {
    try {
      await exec(opts.agyPath, ["plugin", "uninstall", AGY_PLUGIN_NAME]);
    } catch {
      // best effort
    }
  }

  const installed = await exec(opts.agyPath, ["plugin", "install", dir]);
  if (installed.exitCode !== 0) {
    throw new Error(
      `Failed to install agy plugin "${AGY_PLUGIN_NAME}": ${installed.stderr.trim() || installed.stdout.trim() || `exit ${installed.exitCode}`}`,
    );
  }

  const nextStamp: InstallStamp = {
    version,
    nodePath,
    dir,
    installedAt: Date.now(),
    ...(launchEnv ? { launchEnv } : {}),
  };
  await mkdir(path.dirname(stampFile), { recursive: true });
  await writeFile(stampFile, `${JSON.stringify(nextStamp, null, 2)}\n`, { mode: 0o600 });
  await chmod(stampFile, 0o600).catch(() => {});

  return {
    status: stamp || pluginState !== "missing" ? "updated" : "installed",
    dir,
    version,
  };
}

export function createAgyPluginInstaller(
  opts: EnsureAgyPluginOptions & { onInstalled?: (status: AgyPluginInstallStatus, dir: string) => void },
): () => Promise<void> {
  let inflight: Promise<void> | undefined;
  return () => {
    if (!inflight) {
      inflight = ensureAgyPlugin(opts).then(
        (res) => {
          if (res.status !== "current") opts.onInstalled?.(res.status, res.dir);
        },
        (error) => {
          inflight = undefined;
          throw error;
        },
      );
    }
    return inflight;
  };
}
