import type { Context } from "@opencode/plugin/tui/context";
import { batch, createSignal } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { BindingRpc } from "../shared/rpc.js";
import type {
  BindingAlert,
  BindingStatusSnapshot,
  SessionBindingSnapshot,
  TraceFrameDetail,
  TraceFrameSummary,
} from "../shared/types.js";

const MAX_SESSION_LOCAL_FRAMES = 250;
const MAX_GLOBAL_LOCAL_FRAMES = 400;

export interface BindingTuiState {
  status: BindingStatusSnapshot;
  sessions: Record<string, SessionBindingSnapshot | undefined>;
  framesBySession: Record<string, TraceFrameSummary[]>;
  allFrames: TraceFrameSummary[];
  connected: boolean;
  lastError?: string;
}

const INITIAL_STATUS: BindingStatusSnapshot = {
  account: { state: "unknown", identity: "default", message: "正在连接 Antigravity 绑定服务..." },
  catalog: { phase: "loading", source: "none", models: [] },
  quota: { status: "idle", groups: [] },
  sessionsCount: 0,
  updatedAt: 0,
};

export interface BindingTuiStore {
  state: BindingTuiState;
  refreshing: () => boolean;
  syncStatus: (sessionID?: string) => Promise<void>;
  syncTrace: (sessionID?: string) => Promise<void>;
  fetchDetail: (seq: number, sessionID?: string) => Promise<TraceFrameDetail | undefined>;
  clearTrace: (sessionID?: string) => Promise<void>;
  refresh: (scope?: "all" | "models" | "usage", sessionID?: string) => Promise<void>;
  dispose: () => void;
}

function mergeUpsertFrame(
  list: readonly TraceFrameSummary[] | undefined,
  frame: TraceFrameSummary,
  limit: number,
): TraceFrameSummary[] {
  const prev = list ?? [];
  const idx = prev.findIndex((f) => f.seq === frame.seq);
  if (idx >= 0) {
    const next = [...prev];
    next[idx] = frame;
    return next;
  }
  const next = [...prev, frame];
  return next.length > limit ? next.slice(-limit) : next;
}

export function createBindingTuiStore(context: Context): BindingTuiStore {
  const rpc = (context.client as any).rpc(BindingRpc) as {
    getStatus: (input: { sessionID?: string }, opts?: { location?: unknown }) => Promise<any>;
    getTrace: (
      input: { sessionID?: string; afterSeq?: number; limit?: number; channel?: string },
      opts?: { location?: unknown },
    ) => Promise<any>;
    getTraceDetail: (input: { seq: number }, opts?: { location?: unknown }) => Promise<any>;
    clearTrace: (input: { sessionID?: string }, opts?: { location?: unknown }) => Promise<any>;
    refresh: (input: { scope?: "all" | "models" | "usage" }, opts?: { location?: unknown }) => Promise<any>;
    events: {
      on: (name: string, cb: (event: { data: any }) => void) => () => void;
    };
  };

  const resolveOpts = (sessionID?: string) => {
    const sessLoc = sessionID ? context.data.session.get(sessionID)?.location : undefined;
    const location = sessLoc ?? context.location ?? context.data.location.default();
    return location ? { location } : undefined;
  };

  const [state, setState] = createStore<BindingTuiState>({
    status: INITIAL_STATUS,
    sessions: {},
    framesBySession: {},
    allFrames: [],
    connected: false,
  });
  const [refreshing, setRefreshing] = createSignal(false);

  const applyStatus = (raw: unknown, requestedSessionID?: string, fromEvent = false) => {
    if (!raw || typeof raw !== "object") return;
    const snap = raw as BindingStatusSnapshot;
    if (!snap.catalog || !snap.account || !snap.quota) return;

    const keepAccount =
      fromEvent && snap.account.state === "unknown" && state.status.account.state === "logged_in";
    const keepCatalog =
      fromEvent &&
      snap.catalog.phase === "loading" &&
      snap.catalog.models.length === 0 &&
      state.status.catalog.models.length > 0;
    const keepQuota =
      fromEvent &&
      (snap.quota.status === "idle" || snap.quota.status === "loading") &&
      snap.quota.groups.length === 0 &&
      state.status.quota.groups.length > 0;

    batch(() => {
      setState("connected", true);
      setState("lastError", undefined);
      if (!keepAccount) {
        setState("status", "account", reconcile(snap.account));
      }
      if (!keepCatalog) {
        setState("status", "catalog", reconcile(snap.catalog));
      }
      if (!keepQuota) {
        setState("status", "quota", reconcile(snap.quota));
      }
      setState("status", "sessionsCount", snap.sessionsCount);
      setState("status", "updatedAt", snap.updatedAt);

      if (snap.session) {
        setState("sessions", snap.session.sessionID, reconcile(snap.session));
      } else if (requestedSessionID) {
        const existing = state.sessions[requestedSessionID];
        if (!existing || snap.updatedAt >= existing.updatedAt) {
          setState("sessions", requestedSessionID, undefined);
        }
      }

      if (snap.sessions) {
        for (const [sid, sess] of Object.entries(snap.sessions)) {
          setState("sessions", sid, reconcile(sess));
        }
      }

      if (snap.deletedSessionIDs) {
        for (const sid of snap.deletedSessionIDs) {
          setState("sessions", sid, undefined);
        }
      }
    });
  };

  const upsertFrame = (_mode: "append" | "update", frame: TraceFrameSummary) => {
    if (!frame || typeof frame.seq !== "number" || !frame.sessionID) return;

    // Strictly isolated per-session frame ring buffer
    const existingList = state.framesBySession[frame.sessionID];
    if (!existingList) {
      setState("framesBySession", frame.sessionID, [frame]);
    } else {
      const idx = existingList.findIndex((f) => f.seq === frame.seq);
      if (idx >= 0) {
        setState("framesBySession", frame.sessionID, idx, reconcile(frame));
      } else {
        setState("framesBySession", frame.sessionID, (prev) =>
          mergeUpsertFrame(prev, frame, MAX_SESSION_LOCAL_FRAMES),
        );
      }
    }

    // Global ring buffer (only displayed when user explicitly toggles [a] All in Wire Inspector)
    const globalIdx = state.allFrames.findIndex((f) => f.seq === frame.seq);
    if (globalIdx >= 0) {
      setState("allFrames", globalIdx, reconcile(frame));
    } else {
      setState("allFrames", (prev) => mergeUpsertFrame(prev, frame, MAX_GLOBAL_LOCAL_FRAMES));
    }
  };

  const syncStatus = async (sessionID?: string) => {
    try {
      const res = await rpc.getStatus(sessionID ? { sessionID } : {}, resolveOpts(sessionID));
      const data = res && typeof res === "object" && "data" in res ? res.data : res;
      applyStatus(data, sessionID);
    } catch (error) {
      setState("lastError", error instanceof Error ? error.message : String(error));
    }
  };

  const syncTrace = async (sessionID?: string) => {
    try {
      const res = await rpc.getTrace(
        {
          ...(sessionID ? { sessionID } : {}),
          limit: 200,
        },
        resolveOpts(sessionID),
      );
      const data = res && typeof res === "object" && "data" in res ? res.data : res;
      if (!data || !Array.isArray(data.frames)) return;
      const frames = data.frames as TraceFrameSummary[];
      if (sessionID) {
        const own = frames.filter((f) => f.sessionID === sessionID);
        setState("framesBySession", sessionID, reconcile(own));
      } else {
        setState("allFrames", reconcile(frames));
      }
    } catch {
      // ignore transient sync failure
    }
  };

  const fetchDetail = async (seq: number, sessionID?: string): Promise<TraceFrameDetail | undefined> => {
    try {
      const res = await rpc.getTraceDetail({ seq }, resolveOpts(sessionID));
      const data = res && typeof res === "object" && "data" in res ? res.data : res;
      if (data?.found && data.frame) {
        return data.frame as TraceFrameDetail;
      }
    } catch {
      // ignore
    }
    return undefined;
  };

  const clearTrace = async (sessionID?: string) => {
    try {
      await rpc.clearTrace(sessionID ? { sessionID } : {}, resolveOpts(sessionID));
      if (sessionID) {
        setState("framesBySession", sessionID, []);
        setState("allFrames", (prev) => prev.filter((f) => f.sessionID !== sessionID));
      } else {
        setState("framesBySession", reconcile({}));
        setState("allFrames", []);
      }
    } catch {
      // ignore
    }
  };

  const refresh = async (scope: "all" | "models" | "usage" = "all", sessionID?: string) => {
    setRefreshing(true);
    try {
      await rpc.refresh({ scope }, resolveOpts(sessionID));
      await syncStatus(sessionID);
    } catch (error) {
      context.ui.toast.show({
        title: "Antigravity Refresh Failed",
        message: error instanceof Error ? error.message : String(error),
        variant: "error",
      });
    } finally {
      setRefreshing(false);
    }
  };

  const unsubs: Array<() => void> = [];
  try {
    unsubs.push(
      rpc.events.on("status.updated", (event) => {
        applyStatus(event.data, undefined, true);
      }),
    );
    unsubs.push(
      rpc.events.on("trace.frame", (event) => {
        const payload = event.data as { mode?: "append" | "update"; frame?: TraceFrameSummary };
        if (payload?.frame) {
          upsertFrame(payload.mode ?? "append", payload.frame);
        }
      }),
    );
    unsubs.push(
      rpc.events.on("alert", (event) => {
        const alert = event.data as BindingAlert | undefined;
        if (!alert?.message) return;
        context.ui.toast.show({
          title: alert.title,
          message: alert.message,
          variant: alert.level,
          duration: alert.level === "warning" ? 9_000 : 6_000,
          ...(alert.sessionID ? { sessionID: alert.sessionID } : {}),
        });
      }),
    );
  } catch {
    // RPC event stream unavailable
  }

  void syncStatus();

  const pollTimer = setInterval(() => {
    if (!state.connected) {
      void syncStatus();
    }
  }, 3_000);
  pollTimer.unref?.();

  return {
    state,
    refreshing,
    syncStatus,
    syncTrace,
    fetchDetail,
    clearTrace,
    refresh,
    dispose: () => {
      clearInterval(pollTimer);
      for (const stop of unsubs) {
        try {
          stop();
        } catch {
          // ignore
        }
      }
    },
  };
}
