import { usePlugin } from "@opencode/plugin/tui";
import { For, Show } from "solid-js";
import type { QuotaSnapshot } from "../../shared/types.js";
import { formatBar, formatResetCountdown } from "../format.js";

export function QuotaView(props: { quota: QuotaSnapshot; compact?: boolean }) {
  const ctx = usePlugin();

  const bucketColor = (fraction: number) => {
    if (fraction <= 0.15) return ctx.theme.text.feedback.error.base;
    if (fraction <= 0.4) return ctx.theme.text.feedback.warning.base;
    return ctx.theme.text.feedback.success.base;
  };

  const windowTag = (window: string) => {
    if (window === "5h") return "5h ";
    if (window === "weekly") return "7d ";
    return `${window.slice(0, 3).padEnd(3, " ")}`;
  };

  return (
    <box flexDirection="column" gap={props.compact ? 0 : 1}>
      <Show when={props.quota.status === "loading" && props.quota.groups.length === 0}>
        <text fg={ctx.theme.text.muted}>额度加载中...</text>
      </Show>

      <Show when={props.quota.status === "error" && props.quota.groups.length === 0}>
        <text fg={ctx.theme.text.feedback.warning.base}>{props.quota.error ?? "暂时无法获取额度"}</text>
      </Show>

      <For each={props.quota.groups}>
        {(group) => (
          <box flexDirection="column">
            <text fg={ctx.theme.text.base}>
              <b>{group.name}</b>
            </text>
            <Show when={!props.compact && group.description}>
              <text fg={ctx.theme.text.faint}>{group.description}</text>
            </Show>
            <For each={group.buckets}>
              {(bucket) => {
                const pct = Math.round(bucket.remainingFraction * 100);
                const reset = formatResetCountdown(bucket.resetTime);
                const barWidth = props.compact ? 10 : 16;
                return (
                  <text fg={bucketColor(bucket.remainingFraction)}>
                    {windowTag(bucket.window)} {formatBar(bucket.remainingFraction, barWidth)}{" "}
                    {String(pct).padStart(3, " ")}%{reset ? ` (${reset})` : ""}
                  </text>
                );
              }}
            </For>
          </box>
        )}
      </For>
    </box>
  );
}
