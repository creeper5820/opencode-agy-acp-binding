import { usePlugin } from "@opencode/plugin/tui";
import { createEffect, createMemo, For, Show } from "solid-js";
import type { AcpTierInfo, AutoCompactEvent, SessionBindingSnapshot } from "../../shared/types.js";
import {
  formatBar,
  formatCatalogBanner,
  formatDirection,
  formatTokens,
  formatTransition,
} from "../format.js";
import type { BindingTuiStore } from "../store.tsx";
import { QuotaView } from "./quota-view.tsx";

export function AntigravitySidebar(props: { store: BindingTuiStore; sessionID: string }) {
  const ctx = usePlugin();

  createEffect(() => {
    void props.store.syncStatus(props.sessionID);
  });

  const session = createMemo(() => props.store.state.sessions[props.sessionID]);
  const banner = createMemo(() =>
    formatCatalogBanner(props.store.state.status.catalog, props.store.state.status.account),
  );
  const recentFrames = createMemo(() => {
    const interesting = props.store.state.frames.filter(
      (f) => f.method !== "update:available_commands_update",
    );
    const own = interesting.filter((f) => f.sessionID === props.sessionID);
    const source = own.length > 0 ? own : interesting;
    return source.slice(-5);
  });

  const compactFrameLine = (frame: (typeof props.store.state.frames)[number]) => {
    const raw = `${formatDirection(frame.direction)} ${frame.channel.toUpperCase()} ${frame.method} ${frame.summary}`;
    return raw.length > 33 ? `${raw.slice(0, 32)}…` : raw;
  };

  const toneColor = (tone: "info" | "success" | "warning" | "error") => ctx.theme.text.feedback[tone].base;

  return (
    <box
      flexDirection="column"
      border
      borderColor={ctx.theme.border.base}
      padding={1}
      gap={1}
      title="Antigravity"
    >
      {/* Account & Tier */}
      <box flexDirection="column">
        <Show when={props.store.state.status.catalog.tier}>
          {(tier: () => AcpTierInfo) => (
            <text fg={ctx.theme.text.feedback.info.base}>
              <b>★ {tier().name}</b>
            </text>
          )}
        </Show>
        <Show
          when={props.store.state.status.account.account}
          fallback={
            <text fg={ctx.theme.text.muted}>
              {props.store.state.status.account.message ?? "Antigravity CLI"}
            </text>
          }
        >
          {(acc: () => string) => (
            <text fg={ctx.theme.text.muted}>
              {acc()}
              {props.store.state.status.account.agyVersion
                ? ` · v${props.store.state.status.account.agyVersion}`
                : ""}
            </text>
          )}
        </Show>
        <text fg={toneColor(banner().tone)}>{banner().text}</text>
      </box>

      {/* Quotas */}
      <QuotaView quota={props.store.state.status.quota} compact />

      {/* Current Session Context & Cache */}
      <Show when={session()}>
        {(s: () => SessionBindingSnapshot) => {
          const ctxMetrics = () => s().context;
          const usedFraction = () => (ctxMetrics().size > 0 ? ctxMetrics().used / ctxMetrics().size : 0);
          return (
            <box flexDirection="column">
              <text fg={ctx.theme.text.base}>
                <b>Session</b> · {s().agent ?? "default"} · {formatTransition(s().lastTransition)}
              </text>
              <text fg={ctx.theme.text.muted}>
                {s().modelId ?? "-"}
                {s().thoughtLevel ? `#${s().thoughtLevel}` : ""} · meta#{s().metaSeq} · {s().activity}
              </text>
              <text fg={ctx.theme.text.base}>
                Ctx {formatBar(usedFraction(), 10)} {formatTokens(ctxMetrics().used)}/
                {formatTokens(ctxMetrics().size)} ({ctxMetrics().percent}%)
              </text>
              <Show when={ctxMetrics().lastInputTokens > 0}>
                <text fg={ctx.theme.text.feedback.success.base}>
                  Cache {ctxMetrics().cacheHitRate}% ({formatTokens(ctxMetrics().lastCacheReadTokens)}/
                  {formatTokens(ctxMetrics().lastInputTokens)})
                </text>
              </Show>
              <Show when={ctxMetrics().lastAutoCompact}>
                {(ac: () => AutoCompactEvent) => (
                  <text fg={ctx.theme.text.feedback.warning.base}>
                    ⚠ agy 自动压缩: {formatTokens(ac().fromTokens)}→{formatTokens(ac().toTokens)}
                  </text>
                )}
              </Show>
            </box>
          );
        }}
      </Show>

      {/* Compact Real-Time Wire Feed */}
      <box flexDirection="column">
        <text fg={ctx.theme.text.muted}>
          <b>Wire Feed</b> (/agy 打开完整监视器)
        </text>
        <Show
          when={recentFrames().length > 0}
          fallback={<text fg={ctx.theme.text.faint}>等待协议流量...</text>}
        >
          <For each={recentFrames()}>
            {(frame) => {
              const fg =
                frame.status === "error" || frame.status === "denied"
                  ? ctx.theme.text.feedback.error.base
                  : frame.status === "warning"
                    ? ctx.theme.text.feedback.warning.base
                    : frame.direction === "tx"
                      ? ctx.theme.text.feedback.info.base
                      : ctx.theme.text.muted;
              return <text fg={fg}>{compactFrameLine(frame)}</text>;
            }}
          </For>
        </Show>
      </box>
    </box>
  );
}
