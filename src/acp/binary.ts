import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, stat } from "node:fs/promises";
import path from "node:path";
import {
  AGY_PATH_ENV,
  LOGIN_STATUS_TIMEOUT_MS,
  MIN_AGY_VERSION,
  MODELS_EXEC_TIMEOUT_MS,
  USAGE_EXEC_TIMEOUT_MS,
} from "../shared/constants.js";
import type { AccountStatus, AcpModelInfo, QuotaBucket, QuotaGroup, QuotaSnapshot } from "../shared/types.js";

export type ExecFn = (
  file: string,
  args: string[],
  opts?: { env?: NodeJS.ProcessEnv; timeoutMs?: number },
) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

export type AgyProbe =
  | { status: "missing" }
  | { status: "too_old"; path: string; version: string }
  | { status: "failed"; path: string; error: string }
  | { status: "ready"; path: string; version: string };

export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

async function isExecutable(file: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    const info = await stat(file);
    if (!info.isFile()) return false;
    await access(file, platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function resolveAgyPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  const isWin = platform === "win32";
  const exts = isWin ? [".exe", ".com"] : [""];
  const override = env[AGY_PATH_ENV];
  if (override) {
    if (await isExecutable(override, platform)) return override;
    if (isWin) {
      for (const ext of exts) {
        if (ext && !override.toLowerCase().endsWith(ext)) {
          const candidate = `${override}${ext}`;
          if (await isExecutable(candidate, platform)) return candidate;
        }
      }
    }
  }
  const rawPath = isWin ? (env.PATH ?? env.Path ?? "") : (env.PATH ?? "");
  const delimiter = isWin ? ";" : path.delimiter;
  for (const rawEntry of rawPath.split(delimiter)) {
    const entry = isWin ? rawEntry.replace(/^"|"$/g, "") : rawEntry;
    if (!entry) continue;
    for (const ext of exts) {
      const candidate = path.join(entry, `agy${ext}`);
      if (await isExecutable(candidate, platform)) return candidate;
    }
  }
  return null;
}

export const defaultExec: ExecFn = (file, args, opts) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        env: opts?.env,
        timeout: opts?.timeoutMs ?? 15_000,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          const code =
            typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : -1;
          if (code > 0 && (stdout || stderr)) {
            resolve({ stdout: String(stdout), stderr: String(stderr), exitCode: code });
            return;
          }
          reject(error);
          return;
        }
        resolve({ stdout: String(stdout), stderr: String(stderr), exitCode: 0 });
      },
    );
  });

export async function probeAgy(
  env: NodeJS.ProcessEnv = process.env,
  exec: ExecFn = defaultExec,
): Promise<AgyProbe> {
  const agyPath = await resolveAgyPath(env);
  if (!agyPath) return { status: "missing" };
  try {
    const { stdout, stderr, exitCode } = await exec(agyPath, ["--version"], { env, timeoutMs: 10_000 });
    const combined = `${stdout}\n${stderr}`;
    const version = /(\d+\.\d+\.\d+)/.exec(combined)?.[1];
    if (!version || exitCode !== 0) {
      return {
        status: "failed",
        path: agyPath,
        error: `Could not determine agy version: ${combined.trim() || `exit ${exitCode}`}`,
      };
    }
    if (compareVersions(version, MIN_AGY_VERSION) < 0) {
      return { status: "too_old", path: agyPath, version };
    }
    return { status: "ready", path: agyPath, version };
  } catch (error) {
    return {
      status: "failed",
      path: agyPath,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function parseLoginStatusOutput(
  stdout: string,
  stderr: string,
  exitCode: number,
  agyVersion?: string,
): AccountStatus {
  const combined = `${stdout}\n${stderr}`;
  const lines = combined
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^[IWEF]\d{4}\s/.test(line));
  const cleanLine = lines.at(-1) ?? "";

  const signedInMatch = /Signed in as\s+([^\s(]+)(?:\s*\(([^)]+)\))?/i.exec(cleanLine);
  if (exitCode === 0 && signedInMatch) {
    const account = signedInMatch[1]!.trim();
    const methodLabel = signedInMatch[2]?.trim();
    return {
      state: "logged_in",
      identity: account.toLowerCase(),
      account,
      ...(methodLabel ? { methodLabel } : {}),
      ...(agyVersion ? { agyVersion } : {}),
    };
  }

  if (exitCode === 0 && /authenticated|signed in|logged in/i.test(cleanLine)) {
    return {
      state: "logged_in",
      identity: "agy-default",
      account: cleanLine,
      ...(agyVersion ? { agyVersion } : {}),
    };
  }

  if (
    exitCode !== 0 &&
    /could not verify saved credentials|timeout|deadline exceeded|\bEOF\b|connection refused|connection reset|dial tcp|no such host|proxyconnect|tls|network/i.test(
      cleanLine,
    ) &&
    !/invalid_grant|unauthorized|revoked|not signed in|not logged in/i.test(cleanLine)
  ) {
    return {
      state: "unknown",
      identity: "default",
      ...(agyVersion ? { agyVersion } : {}),
      message: cleanLine,
    };
  }

  return {
    state: "logged_out",
    identity: "logged-out",
    ...(agyVersion ? { agyVersion } : {}),
    message: cleanLine || 'Not signed in. Run "agy login" in a terminal.',
  };
}

export async function queryLoginStatus(
  agyPath: string,
  env: NodeJS.ProcessEnv = process.env,
  agyVersion?: string,
  exec: ExecFn = defaultExec,
): Promise<AccountStatus> {
  try {
    const res = await exec(agyPath, ["login", "--status"], {
      env,
      timeoutMs: LOGIN_STATUS_TIMEOUT_MS,
    });
    return parseLoginStatusOutput(res.stdout, res.stderr, res.exitCode, agyVersion);
  } catch (error) {
    return {
      state: "unknown",
      identity: "default",
      ...(agyVersion ? { agyVersion } : {}),
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

export function parseAgyModelsOutput(stdout: string): AcpModelInfo[] | undefined {
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const command = event.command as { data?: { models?: unknown } } | undefined;
    const raw = command?.data?.models;
    if (event.event !== "command_result" || !Array.isArray(raw)) continue;
    const seen = new Set<string>();
    const models: AcpModelInfo[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const rec = item as { id?: unknown; label?: unknown };
      if (typeof rec.id !== "string" || !rec.id || seen.has(rec.id)) continue;
      seen.add(rec.id);
      models.push(
        typeof rec.label === "string" && rec.label.length > 0
          ? { modelId: rec.id, name: rec.label }
          : { modelId: rec.id },
      );
    }
    return models;
  }
  return undefined;
}

export async function queryAgyModels(
  agyPath: string,
  env: NodeJS.ProcessEnv = process.env,
  exec: ExecFn = defaultExec,
): Promise<{ models: AcpModelInfo[]; recognized: boolean }> {
  const { stdout } = await exec(agyPath, ["--output-format", "stream-json", "models"], {
    env,
    timeoutMs: MODELS_EXEC_TIMEOUT_MS,
  });
  const models = parseAgyModelsOutput(stdout);
  return models ? { models, recognized: true } : { models: [], recognized: false };
}

export function parseAgyUsageOutput(stdout: string, now = Date.now()): QuotaSnapshot | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    for (const line of trimmed.split(/\r?\n/).reverse()) {
      try {
        const candidate = JSON.parse(line) as Record<string, unknown>;
        if (candidate && typeof candidate === "object" && "command" in candidate) {
          parsed = candidate;
          break;
        }
      } catch {
        // continue scanning
      }
    }
  }
  if (!parsed) return undefined;
  const cmdData = (parsed.command as { data?: unknown } | undefined)?.data as
    | { description?: unknown; groups?: unknown }
    | undefined;
  if (!cmdData || !Array.isArray(cmdData.groups)) return undefined;

  const groups: QuotaGroup[] = [];
  for (const rawGroup of cmdData.groups) {
    if (!rawGroup || typeof rawGroup !== "object") continue;
    const g = rawGroup as { name?: unknown; description?: unknown; buckets?: unknown };
    if (typeof g.name !== "string") continue;
    const buckets: QuotaBucket[] = [];
    if (Array.isArray(g.buckets)) {
      for (const rawBucket of g.buckets) {
        if (!rawBucket || typeof rawBucket !== "object") continue;
        const b = rawBucket as {
          id?: unknown;
          name?: unknown;
          window?: unknown;
          remaining_fraction?: unknown;
          reset_time?: unknown;
          description?: unknown;
        };
        if (typeof b.remaining_fraction !== "number" || !Number.isFinite(b.remaining_fraction)) continue;
        const resetTime = typeof b.reset_time === "string" && b.reset_time ? b.reset_time : undefined;
        const bucketDesc = typeof b.description === "string" ? b.description : undefined;
        buckets.push({
          id: typeof b.id === "string" ? b.id : `${g.name}-${buckets.length}`,
          name: typeof b.name === "string" ? b.name : "Remaining",
          window: typeof b.window === "string" ? b.window : "unknown",
          remainingFraction: Math.max(0, Math.min(1, b.remaining_fraction)),
          ...(resetTime !== undefined ? { resetTime } : {}),
          ...(bucketDesc !== undefined ? { description: bucketDesc } : {}),
        });
      }
    }
    const groupDesc = typeof g.description === "string" ? g.description : undefined;
    groups.push({
      name: g.name,
      ...(groupDesc !== undefined ? { description: groupDesc } : {}),
      buckets,
    });
  }

  const desc = typeof cmdData.description === "string" ? cmdData.description : undefined;
  return {
    status: "ready",
    groups,
    ...(desc !== undefined ? { description: desc } : {}),
    updatedAt: now,
  };
}

export async function queryAgyUsage(
  agyPath: string,
  env: NodeJS.ProcessEnv = process.env,
  exec: ExecFn = defaultExec,
): Promise<QuotaSnapshot> {
  try {
    const res = await exec(agyPath, ["usage", "--json"], {
      env,
      timeoutMs: USAGE_EXEC_TIMEOUT_MS,
    });
    const parsed = parseAgyUsageOutput(res.stdout);
    if (parsed) return parsed;
    return {
      status: "error",
      groups: [],
      error: res.stderr.trim() || res.stdout.trim() || "Unrecognized agy usage output",
      updatedAt: Date.now(),
    };
  } catch (error) {
    return {
      status: "error",
      groups: [],
      error: error instanceof Error ? error.message : String(error),
      updatedAt: Date.now(),
    };
  }
}
