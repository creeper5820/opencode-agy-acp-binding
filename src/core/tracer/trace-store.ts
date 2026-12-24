import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  TRACE_DISK_MAX_FILES,
  TRACE_DISK_PAYLOAD_CHARS,
  TRACE_DISK_SESSION_LIMIT,
} from "../../shared/constants.js";
import type { TraceFrameSummary } from "../../shared/types.js";

export interface PersistedTraceFrame {
  summary: TraceFrameSummary;
  payload: string;
  truncated: boolean;
}

interface TraceFileEnvelope {
  version: 1;
  sessionID: string;
  updatedAt: number;
  frames: PersistedTraceFrame[];
}

function isPersistableSession(sessionID: string): boolean {
  if (!sessionID) return false;
  if (sessionID.startsWith("__") || sessionID.startsWith("\0")) return false;
  if (sessionID.includes(":")) return false;
  return true;
}

function safeFileName(sessionID: string): string {
  return `${sessionID.replace(/[^A-Za-z0-9._-]/g, "_")}.json`;
}

function clampPayload(payload: string, truncated: boolean): { payload: string; truncated: boolean } {
  if (payload.length <= TRACE_DISK_PAYLOAD_CHARS) return { payload, truncated };
  return {
    payload: `${payload.slice(0, TRACE_DISK_PAYLOAD_CHARS)}\n... [persisted preview truncated: total ${payload.length} chars]`,
    truncated: true,
  };
}

function isValidSummary(raw: unknown, expectedSessionID: string): raw is TraceFrameSummary {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r.ts === "number" &&
    r.sessionID === expectedSessionID &&
    typeof r.channel === "string" &&
    typeof r.direction === "string" &&
    typeof r.kind === "string" &&
    typeof r.status === "string" &&
    typeof r.method === "string" &&
    typeof r.summary === "string" &&
    typeof r.bytes === "number"
  );
}

/**
 * Lightweight per-session disk store for bounded redacted protocol trace frames so
 * re-entering a session (or restarting OpenCode) restores the sidebar Wire Feed and
 * `/agy` Wire Inspector history immediately without leaking across sessions.
 */
export class TraceDiskStore {
  private readonly dir: string;
  private dirReady = false;
  private writeCount = 0;

  constructor(dir: string) {
    this.dir = dir;
  }

  canPersist(sessionID: string): boolean {
    return isPersistableSession(sessionID);
  }

  async loadSession(sessionID: string): Promise<PersistedTraceFrame[]> {
    if (!isPersistableSession(sessionID)) return [];
    const file = path.join(this.dir, safeFileName(sessionID));
    try {
      const raw = await readFile(file, "utf8");
      const parsed = JSON.parse(raw) as Partial<TraceFileEnvelope>;
      if (parsed?.version !== 1 || parsed.sessionID !== sessionID || !Array.isArray(parsed.frames)) {
        return [];
      }
      const out: PersistedTraceFrame[] = [];
      for (const item of parsed.frames) {
        if (!item || typeof item !== "object") continue;
        if (!isValidSummary(item.summary, sessionID)) continue;
        if (typeof item.payload !== "string") continue;
        out.push({
          summary: item.summary,
          payload: item.payload,
          truncated: Boolean(item.truncated),
        });
      }
      return out.slice(-TRACE_DISK_SESSION_LIMIT);
    } catch {
      return [];
    }
  }

  async saveSession(sessionID: string, frames: readonly PersistedTraceFrame[]): Promise<void> {
    if (!isPersistableSession(sessionID)) return;
    if (frames.length === 0) {
      await this.deleteSession(sessionID);
      return;
    }
    try {
      if (!this.dirReady) {
        await mkdir(this.dir, { recursive: true });
        this.dirReady = true;
      }
      const bounded = frames.slice(-TRACE_DISK_SESSION_LIMIT).map((f) => {
        const clamped = clampPayload(f.payload, f.truncated);
        return {
          summary: f.summary,
          payload: clamped.payload,
          truncated: clamped.truncated,
        };
      });
      const envelope: TraceFileEnvelope = {
        version: 1,
        sessionID,
        updatedAt: Date.now(),
        frames: bounded,
      };
      const file = path.join(this.dir, safeFileName(sessionID));
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tmp, JSON.stringify(envelope), { mode: 0o600 });
      await rename(tmp, file);

      if (++this.writeCount % 10 === 0) {
        void this.pruneOldFiles().catch(() => {});
      }
    } catch {
      // Best-effort persistence: never break protocol tracing
    }
  }

  async deleteSession(sessionID: string): Promise<void> {
    if (!isPersistableSession(sessionID)) return;
    const file = path.join(this.dir, safeFileName(sessionID));
    await rm(file, { force: true }).catch(() => {});
  }

  async deleteAll(): Promise<void> {
    try {
      const entries = await readdir(this.dir);
      await Promise.all(
        entries
          .filter((name) => name.endsWith(".json"))
          .map((name) => rm(path.join(this.dir, name), { force: true }).catch(() => {})),
      );
    } catch {
      // ignore missing directory
    }
  }

  private async pruneOldFiles(): Promise<void> {
    const entries = await readdir(this.dir);
    const jsonFiles = entries.filter((name) => name.endsWith(".json"));
    if (jsonFiles.length <= TRACE_DISK_MAX_FILES) return;
    const stats = await Promise.all(
      jsonFiles.map(async (name) => {
        const full = path.join(this.dir, name);
        const s = await stat(full).catch(() => undefined);
        return { full, mtimeMs: s?.mtimeMs ?? 0 };
      }),
    );
    stats.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const excess = stats.length - TRACE_DISK_MAX_FILES;
    await Promise.all(stats.slice(0, excess).map((f) => rm(f.full, { force: true }).catch(() => {})));
  }
}
