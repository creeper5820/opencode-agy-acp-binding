import type { Context } from "@opencode/plugin/tui/context";
import { createSignal } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { BindingRpc } from "../shared/rpc.js";
import type {
  BindingAlert,
  BindingStatusSnapshot,
  SessionBindingSnapshot,
  TraceFrameDetail,
  TraceFrameSummary,
} from "../shared/types.js";

const MAX_LOCAL_FRAMES = 400;

export interface BindingTuiState {
  status: BindingStatusSnapshot;
  sessions: Record<string, SessionBindingSnapshot>;
  frames: TraceFrameSummary[];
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
  fetchDetail: (seq: number) => Promise<TraceFrameDetail | undefined>;
  clearTrace: (sessionID?: string) => Promise<void>;
  refresh: (scope?: "all" | "models" | "usage") => Promise<void>;
  dispose: () => void;
}

export function createBindingTuiStore(context: Context): BindingTuiStore {
  const rpc = (context.client as any).rpc(BindingRpc) as {
    getStatus: (input: { sessionID?: string }) => Promise<any>;
    getTrace: (input: {
      sessionID?: string;
      afterSeq?: number;
      limit?: number;
      channel?: string;
    }) => Promise<any>;
    getTraceDetail: (input: { seq: number }) => Promise<any>;
    clearTrace: (input: { sessionID?: string }) => Promise<any>;
    refresh: (input: { scope?: "all" | "models" | "usage" }) => Promise<any>;
    events: {
      on: (name: string, cb: (event: { data: any }) => void) => () => void;
    };
  };

  const [state, setState] = createStore<BindingTuiState>({
    status: INITIAL_STATUS,
    sessions: {},
    frames: [],
    connected: false,
  });
  const [refreshing, setRefreshing] = createSignal(false);

  const applyStatus = (raw: unknown) => {
    if (!raw || typeof raw !== "object") return;
    const snap = raw as BindingStatusSnapshot;
    if (!snap.catalog || !snap.account || !snap.quota) return;
    setState("connected", true);
    setState("lastError", undefined);
    setState("status", reconcile(snap));
    if (snap.session) {
      setState("sessions", snap.session.sessionID, reconcile(snap.session));
    }
  };

  const upsertFrame = (mode: "append" | "update", frame: TraceFrameSummary) => {
    if (!frame || typeof frame.seq !== "number") return;
    const idx = state.frames.findIndex((f) => f.seq === frame.seq);
    if (idx >= 0) {
      setState("frames", idx, reconcile(frame));
      return;
    }
    if (mode === "update" && idx < 0) {
      setState("frames", (prev) => [...prev, frame].slice(-MAX_LOCAL_FRAMES));
      return;
    }
    setState("frames", (prev) => {
      const next = [...prev, frame];
      return next.length > MAX_LOCAL_FRAMES ? next.slice(-MAX_LOCAL_FRAMES) : next;
    });
  };

  const syncStatus = async (sessionID?: string) => {
    try {
      const res = await rpc.getStatus(sessionID ? { sessionID } : {});
      const data = res && typeof res === "object" && "data" in res ? res.data : res;
      applyStatus(data);
    } catch (error) {
      setState("lastError", error instanceof Error ? error.message : String(error));
    }
  };

  const syncTrace = async (sessionID?: string) => {
    try {
      const res = await rpc.getTrace({
        ...(sessionID ? { sessionID } : {}),
        limit: 200,
      });
      const data = res && typeof res === "object" && "data" in res ? res.data : res;
      if (data && Array.isArray(data.frames)) {
        setState("frames", reconcile(data.frames as TraceFrameSummary[]));
      }
    } catch {
      // ignore transient sync failure
    }
  };

  const fetchDetail = async (seq: number): Promise<TraceFrameDetail | undefined> => {
    try {
      const res = await rpc.getTraceDetail({ seq });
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
      await rpc.clearTrace(sessionID ? { sessionID } : {});
      if (sessionID) {
        setState("frames", (prev) => prev.filter((f) => f.sessionID !== sessionID));
      } else {
        setState("frames", []);
      }
    } catch {
      // ignore
    }
  };

  const refresh = async (scope: "all" | "models" | "usage" = "all") => {
    setRefreshing(true);
    try {
      await rpc.refresh({ scope });
      await syncStatus();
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
        applyStatus(event.data);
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
  void syncTrace();

  return {
    state,
    refreshing,
    syncStatus,
    syncTrace,
    fetchDetail,
    clearTrace,
    refresh,
    dispose: () => {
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
