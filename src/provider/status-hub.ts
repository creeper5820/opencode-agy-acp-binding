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

  updateSession(snapshot: SessionBindingSnapshot): void {
    this.sessions.set(snapshot.sessionID, snapshot);
    this.scheduleStatusPush();
  }

  deleteSession(sessionID: string): void {
    if (this.sessions.delete(sessionID)) {
      this.scheduleStatusPush();
    }
  }

  emitAlert(alert: Omit<BindingAlert, "at">): void {
    const full: BindingAlert = { ...alert, at: Date.now() };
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
            error: next.error,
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
      this.emitter?.emitStatus(this.getSnapshot());
    }, 40);
    this.statusTimer.unref?.();
  }

  dispose(): void {
    if (this.statusTimer) clearTimeout(this.statusTimer);
    this.unsubTracer();
    this.emitter = undefined;
  }
}
