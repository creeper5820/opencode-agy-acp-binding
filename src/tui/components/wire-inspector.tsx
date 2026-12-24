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

  // Reset selection & sync isolated session trace whenever sessionID, location, or scope changes
  createEffect(() => {
    const sid = props.sessionID;
    const all = scopeAll();
    const _locDir = ctx.data.session.get(sid)?.location?.directory;
    void _locDir;
    setSelectedSeq(undefined);
    setDetail(undefined);
    void props.store.syncTrace(all ? undefined : sid);
  });

  const visibleFrames = createMemo<TraceFrameSummary[]>(() => {
    const ch = channel();
    const base = scopeAll()
      ? props.store.state.allFrames
      : (props.store.state.framesBySession[props.sessionID] ?? []);
    if (ch === "all") return base;
    return base.filter((f) => f.channel === ch);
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

  const detailMetaLine = createMemo(() => {
    const item = detail();
    if (!item) return "选择一条传输帧查看完整报文。";
    const dirLabel =
      item.direction === "tx" ? "OpenCode → agy" : item.direction === "rx" ? "agy → OpenCode" : "Internal";
    const dur = item.durationMs !== undefined ? ` · ${item.durationMs}ms` : "";
    return `#${item.seq} · ${formatDirection(item.direction)} ${dirLabel} · ${item.channel.toUpperCase()} · ${item.method} · ${formatBytes(item.bytes)}${dur}`;
  });

  return (
    <box
      flexDirection="column"
      width="100%"
      flexGrow={1}
      flexBasis={0}
      minHeight={0}
      overflow="hidden"
      gap={1}
    >
      {/* Fixed 1-row filter/control bar */}
      <box
        flexDirection="row"
        justifyContent="space-between"
        width="100%"
        height={1}
        minHeight={1}
        maxHeight={1}
        flexShrink={0}
        overflow="hidden"
        gap={1}
      >
        <text fg={ctx.theme.text.muted} flexGrow={1} wrapMode="none" truncate>
          [a] 范围:{scopeAll() ? "全部" : "当前会话"} · [c] 通道:{channel().toUpperCase()} · [p]{" "}
          {paused() ? "已暂停" : "实时跟随"} · [x] 清空
        </text>
        <text fg={ctx.theme.text.faint} flexShrink={0} wrapMode="none">
          {visibleFrames().length} frames
        </text>
      </box>

      {/* Fixed 45% height Protocol Timeline */}
      <box
        flexDirection="column"
        width="100%"
        flexGrow={45}
        flexBasis={0}
        minHeight={0}
        overflow="hidden"
        border
        borderColor={ctx.theme.border.base}
        paddingX={1}
        paddingY={0}
        title="Protocol Timeline (↑/↓ 或 j/k 选择)"
      >
        <scrollbox width="100%" flexGrow={1} minHeight={0} stickyScroll={!paused()} stickyStart="bottom">
          <Show
            when={visibleFrames().length > 0}
            fallback={
              <text fg={ctx.theme.text.faint} wrapMode="none" truncate>
                {scopeAll() ? "暂无协议传输记录。" : "当前会话暂无协议传输记录，发一条消息即可实时查看。"}
              </text>
            }
          >
            <For each={visibleFrames()}>
              {(frame) => {
                const isSelected = () => selectedSeq() === frame.seq;
                const dur = frame.durationMs !== undefined ? ` ${frame.durationMs}ms` : "";
                const methodLabel =
                  frame.method.length > 16 ? `${frame.method.slice(0, 15)}…` : frame.method.padEnd(16, " ");
                const displaySummary = frame.summary.replace(/call_mcp_tool→/g, "mcp→");
                return (
                  <box
                    width="100%"
                    height={1}
                    minHeight={1}
                    maxHeight={1}
                    flexShrink={0}
                    overflow="hidden"
                    backgroundColor={isSelected() ? ctx.theme.background.selection : undefined}
                  >
                    <text
                      fg={isSelected() ? ctx.theme.text.selection : frameColor(frame)}
                      wrapMode="none"
                      truncate
                    >
                      {isSelected() ? "▸ " : "  "}
                      {formatTimeShort(frame.ts)} {formatDirection(frame.direction)}{" "}
                      {frame.channel.toUpperCase().padEnd(3, " ")} {methodLabel} {displaySummary} (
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

      {/* Fixed 55% height Payload Detail */}
      <box
        flexDirection="column"
        width="100%"
        flexGrow={55}
        flexBasis={0}
        minHeight={0}
        overflow="hidden"
        border
        borderColor={ctx.theme.border.base}
        paddingX={1}
        paddingY={0}
        title="Payload 详情 (OpenCode ↔ agy)"
      >
        {/* Pinned 1-row frame metadata header */}
        <box width="100%" height={1} minHeight={1} maxHeight={1} flexShrink={0} overflow="hidden">
          <text fg={detail() ? ctx.theme.text.muted : ctx.theme.text.faint} wrapMode="none" truncate>
            {detailMetaLine()}
          </text>
        </box>
        <scrollbox width="100%" flexGrow={1} flexBasis={0} minHeight={0}>
          <Show when={detail()}>
            {(item: () => TraceFrameDetail) => (
              <text fg={ctx.theme.text.base} wrapMode="char">
                {item().payload}
              </text>
            )}
          </Show>
        </scrollbox>
      </box>
    </box>
  );
}
