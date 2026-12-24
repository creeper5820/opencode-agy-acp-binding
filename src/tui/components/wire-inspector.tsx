import { usePlugin } from "@opencode/plugin/tui";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import type { TraceFrameDetail, TraceFrameSummary } from "../../shared/types.js";
import { formatBytes, formatDirection, formatTimeShort } from "../format.js";
import type { BindingTuiStore } from "../store.tsx";

type ChannelFilter = "all" | "acp" | "mcp" | "system";
const CHANNEL_CYCLE: ChannelFilter[] = ["all", "acp", "mcp", "system"];

export function WireInspector(props: { store: BindingTuiStore; sessionID: string; active: boolean }) {
  const ctx = usePlugin();
  const [scopeAll, setScopeAll] = createSignal(false);
  const [channel, setChannel] = createSignal<ChannelFilter>("all");
  const [paused, setPaused] = createSignal(false);
  const [selectedSeq, setSelectedSeq] = createSignal<number | undefined>(undefined);
  const [detail, setDetail] = createSignal<TraceFrameDetail | undefined>(undefined);

  const visibleFrames = createMemo<TraceFrameSummary[]>(() => {
    const ch = channel();
    const all = scopeAll();
    return props.store.state.frames.filter((f) => {
      if (!all && f.sessionID !== props.sessionID) return false;
      if (ch !== "all" && f.channel !== ch) return false;
      return true;
    });
  });

  // Auto-follow latest frame unless paused
  createEffect(() => {
    const list = visibleFrames();
    if (list.length === 0) {
      setSelectedSeq(undefined);
      return;
    }
    const cur = selectedSeq();
    if (!paused() || cur === undefined || !list.some((f) => f.seq === cur)) {
      setSelectedSeq(list[list.length - 1]!.seq);
    }
  });

  // Fetch full redacted payload on demand whenever selection changes
  createEffect(() => {
    const seq = selectedSeq();
    if (seq === undefined) {
      setDetail(undefined);
      return;
    }
    let cancelled = false;
    void props.store.fetchDetail(seq, props.sessionID).then((res) => {
      if (!cancelled) setDetail(res);
    });
    return () => {
      cancelled = true;
    };
  });

  const moveSelection = (delta: number) => {
    const list = visibleFrames();
    if (list.length === 0) return;
    setPaused(true);
    const cur = selectedSeq();
    const idx = cur === undefined ? list.length - 1 : list.findIndex((f) => f.seq === cur);
    const nextIdx = Math.max(0, Math.min(list.length - 1, (idx < 0 ? list.length - 1 : idx) + delta));
    setSelectedSeq(list[nextIdx]!.seq);
  };

  ctx.keymap.layer(() => ({
    enabled: () => props.active,
    commands: [
      { id: "agy.wire.down", bind: "j", run: () => moveSelection(1) },
      { id: "agy.wire.up", bind: "k", run: () => moveSelection(-1) },
      { id: "agy.wire.downArrow", bind: "down", run: () => moveSelection(1) },
      { id: "agy.wire.upArrow", bind: "up", run: () => moveSelection(-1) },
      {
        id: "agy.wire.scope",
        bind: "a",
        run: () => setScopeAll((v) => !v),
      },
      {
        id: "agy.wire.channel",
        bind: "c",
        run: () =>
          setChannel((cur) => CHANNEL_CYCLE[(CHANNEL_CYCLE.indexOf(cur) + 1) % CHANNEL_CYCLE.length]!),
      },
      {
        id: "agy.wire.pause",
        bind: "p",
        run: () => setPaused((v) => !v),
      },
      {
        id: "agy.wire.clear",
        bind: "x",
        run: () => {
          void props.store.clearTrace(scopeAll() ? undefined : props.sessionID);
        },
      },
    ],
  }));

  const frameColor = (frame: TraceFrameSummary) => {
    if (frame.status === "error" || frame.status === "denied") {
      return ctx.theme.text.feedback.error.base;
    }
    if (frame.status === "warning") return ctx.theme.text.feedback.warning.base;
    if (frame.status === "pending") return ctx.theme.text.feedback.info.base;
    if (frame.direction === "tx") return ctx.theme.text.feedback.info.base;
    return ctx.theme.text.base;
  };

  return (
    <box flexDirection="column" flexGrow={1} minHeight={0} gap={1}>
      <box flexDirection="row" justifyContent="space-between" flexShrink={0}>
        <text fg={ctx.theme.text.muted}>
          [a] 范围:{scopeAll() ? "全部" : "当前会话"} · [c] 通道:{channel().toUpperCase()} · [p]{" "}
          {paused() ? "已暂停" : "实时跟随"} · [x] 清空
        </text>
        <text fg={ctx.theme.text.faint}>{visibleFrames().length} frames</text>
      </box>

      <box
        flexDirection="column"
        flexGrow={1}
        flexBasis={0}
        minHeight={0}
        border
        borderColor={ctx.theme.border.base}
        padding={1}
        title="Protocol Timeline (↑/↓ 或 j/k 选择)"
      >
        <scrollbox flexGrow={1} minHeight={0} stickyScroll={!paused()} stickyStart="bottom">
          <Show
            when={visibleFrames().length > 0}
            fallback={<text fg={ctx.theme.text.faint}>暂无协议传输记录，发一条消息即可实时查看。</text>}
          >
            <For each={visibleFrames()}>
              {(frame) => {
                const isSelected = () => selectedSeq() === frame.seq;
                const dur = frame.durationMs !== undefined ? ` ${frame.durationMs}ms` : "";
                const methodLabel =
                  frame.method.length > 18 ? `${frame.method.slice(0, 17)}…` : frame.method.padEnd(18, " ");
                const summaryText =
                  frame.summary.length > 26 ? `${frame.summary.slice(0, 25)}…` : frame.summary;
                return (
                  <box backgroundColor={isSelected() ? ctx.theme.background.selection : undefined}>
                    <text fg={isSelected() ? ctx.theme.text.selection : frameColor(frame)}>
                      {isSelected() ? "▸ " : "  "}
                      {formatTimeShort(frame.ts)} {formatDirection(frame.direction)}{" "}
                      {frame.channel.toUpperCase().padEnd(3, " ")} {methodLabel} {summaryText} (
                      {formatBytes(frame.bytes)}
                      {dur})
                    </text>
                  </box>
                );
              }}
            </For>
          </Show>
        </scrollbox>
      </box>

      <box
        flexDirection="column"
        flexGrow={1}
        flexBasis={0}
        minHeight={0}
        border
        borderColor={ctx.theme.border.base}
        padding={1}
        title="Payload 详情 (OpenCode ↔ agy)"
      >
        <scrollbox flexGrow={1} minHeight={0}>
          <Show
            when={detail()}
            fallback={<text fg={ctx.theme.text.faint}>选择一条传输帧查看完整报文。</text>}
          >
            {(item: () => TraceFrameDetail) => (
              <box flexDirection="column" gap={1}>
                <text fg={ctx.theme.text.muted}>
                  #{item().seq} · {formatDirection(item().direction)}{" "}
                  {item().direction === "tx"
                    ? "OpenCode → agy"
                    : item().direction === "rx"
                      ? "agy → OpenCode"
                      : "Internal"}{" "}
                  · {item().channel.toUpperCase()} · {item().method} · {formatBytes(item().bytes)}
                  {item().durationMs !== undefined ? ` · ${item().durationMs}ms` : ""}
                </text>
                <text fg={ctx.theme.text.base}>{item().payload}</text>
              </box>
            )}
          </Show>
        </scrollbox>
      </box>
    </box>
  );
}
