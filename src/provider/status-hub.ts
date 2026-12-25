import { queryAgyUsage } from "../acp/binary.js";
import type { ProtocolTracer, TracePushEvent } from "../core/tracer/protocol-tracer.js";
import { USAGE_MIN_REFRESH_GAP_MS } from "../shared/constants.js";
import type {
  AccountStatus,
  BindingAlert,
  BindingStatusSnapshot,
  CatalogSnapshot,
  QuotaSnapshot,
  SessionBindingSnapshot,
} from "../shared/types.js";

export interface StatusHubEmitter {
  emitStatus(snapshot: BindingStatusSnapshot): void;
  emitTrace(event: TracePushEvent): void;
  emitAlert(alert: BindingAlert): void;
}

/**
 * Aggregates live status (account, catalog, tier, quota, per-session binding/context
 * metrics) and pushes updates + protocol trace frames over RPC to the TUI.
 */
export class StatusHub {
  readonly tracer: ProtocolTracer;

  private account: AccountStatus = {
    state: "unknown",
    identity: "default",
    message: "Checking Antigravity CLI status...",
  };
  private catalog: CatalogSnapshot = {
    phase: "loading",
    source: "none",
    models: [],
  };
  private quota: QuotaSnapshot = {
    status: "idle",
    groups: [],
  };
  private readonly sessions = new Map<string, SessionBindingSnapshot>();
  private readonly dirtySessions = new Set<string>();
  private readonly deletedSessions = new Set<string>();
  private emitter?: StatusHubEmitter;
  private inflightQuota?: Promise<QuotaSnapshot>;
  private lastQuotaRefreshAt = 0;
  private statusTimer?: ReturnType<typeof setTimeout>;
  private readonly unsubTracer: () => void;

  constructor(tracer: ProtocolTracer) {
    this.tracer = tracer;
    this.unsubTracer = tracer.onFrame((event) => {
      this.emitter?.emitTrace(event);
    });
  }

  attachEmitter(emitter: StatusHubEmitter | undefined): void {
    this.emitter = emitter;
  }

  setAccount(account: AccountStatus): void {
    this.account = account;
    this.scheduleStatusPush();
  }

  getAccount(): AccountStatus {
    return this.account;
  }

  setCatalog(catalog: CatalogSnapshot): void {
    this.catalog = catalog;
    this.scheduleStatusPush();
  }

  setQuota(quota: QuotaSnapshot): void {
    this.quota = quota;
    this.scheduleStatusPush();
  }

  hasSession(sessionID: string): boolean {
    return this.sessions.has(sessionID);
  }

  /** Seeds a restored snapshot from disk only if no live snapshot is already present. */
  seedSession(snapshot: SessionBindingSnapshot): void {
    if (this.sessions.has(snapshot.sessionID)) return;
    this.sessions.set(snapshot.sessionID, snapshot);
  }

  updateSession(snapshot: SessionBindingSnapshot): void {
    this.sessions.set(snapshot.sessionID, snapshot);
    this.deletedSessions.delete(snapshot.sessionID);
    this.dirtySessions.add(snapshot.sessionID);
    this.scheduleStatusPush();
  }

  deleteSession(sessionID: string): void {
    if (this.sessions.delete(sessionID)) {
      this.dirtySessions.delete(sessionID);
      this.deletedSessions.add(sessionID);
      this.scheduleStatusPush();
    }
  }

  emitAlert(alert: Omit<BindingAlert, "at">): void {
    const { sessionID, ...rest } = alert;
    const full: BindingAlert = {
      ...rest,
      ...(sessionID ? { sessionID } : {}),
      at: Date.now(),
    };
    this.emitter?.emitAlert(full);
  }

  getSnapshot(sessionID?: string): BindingStatusSnapshot {
    const session = sessionID ? this.sessions.get(sessionID) : undefined;
    return {
      account: this.account,
      catalog: this.catalog,
      quota: this.quota,
      ...(session ? { session } : {}),
      sessionsCount: this.sessions.size,
      updatedAt: Date.now(),
    };
  }

  async refreshQuota(agyPath: string, env: NodeJS.ProcessEnv, force = false): Promise<QuotaSnapshot> {
    const now = Date.now();
    if (!force && this.quota.status === "ready" && now - this.lastQuotaRefreshAt < USAGE_MIN_REFRESH_GAP_MS) {
      return this.quota;
    }
    if (this.inflightQuota) return this.inflightQuota;

    if (this.quota.groups.length === 0) {
      this.quota = { ...this.quota, status: "loading" };
      this.scheduleStatusPush();
    }

    const run = queryAgyUsage(agyPath, env)
      .then((next) => {
        this.lastQuotaRefreshAt = Date.now();
        // Preserve existing groups if refresh errored transiently
        if (next.status === "error" && this.quota.groups.length > 0) {
          this.quota = {
            ...this.quota,
            ...(next.error !== undefined ? { error: next.error } : {}),
          };
        } else {
          this.quota = next;
        }
        this.scheduleStatusPush();
        return this.quota;
      })
      .finally(() => {
        this.inflightQuota = undefined;
      });

    this.inflightQuota = run;
    return run;
  }

  private scheduleStatusPush(): void {
    if (!this.emitter || this.statusTimer) return;
    this.statusTimer = setTimeout(() => {
      this.statusTimer = undefined;
      const dirty: Record<string, SessionBindingSnapshot> = {};
      for (const sid of this.dirtySessions) {
        const snap = this.sessions.get(sid);
        if (snap) dirty[sid] = snap;
      }
      this.dirtySessions.clear();
      const deleted = [...this.deletedSessions];
      this.deletedSessions.clear();

      const snapshot: BindingStatusSnapshot = {
        ...this.getSnapshot(),
        ...(Object.keys(dirty).length > 0 ? { sessions: dirty } : {}),
        ...(deleted.length > 0 ? { deletedSessionIDs: deleted } : {}),
      };
      this.emitter?.emitStatus(snapshot);
    }, 40);
    this.statusTimer.unref?.();
  }

  dispose(): void {
    if (this.statusTimer) clearTimeout(this.statusTimer);
    this.unsubTracer();
    this.emitter = undefined;
  }
}
