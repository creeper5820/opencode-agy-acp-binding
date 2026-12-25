import { usePlugin } from "@opencode/plugin/tui";
import { createMemo, For, Show } from "solid-js";
import type { QuotaBucket, QuotaSnapshot } from "../../shared/types.js";
import { formatResetCountdown, splitBar } from "../format.js";

const COMPACT_QUOTA_HEIGHT = 6;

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
    return window.length <= 2 ? `${window.padEnd(2, " ")} ` : `${window.slice(0, 3)} `;
  };

  const visibleGroups = createMemo(() =>
    props.compact ? props.quota.groups.slice(0, 2) : props.quota.groups,
  );

  const emptyMessage = createMemo(() => {
    if (props.quota.status === "error") return props.quota.error ?? "暂时无法获取额度";
    if (props.quota.status === "loading" || props.quota.status === "idle") return "额度加载中...";
    return "暂无额度数据";
  });

  const renderBucketRow = (bucket: QuotaBucket, barWidth: number) => {
    const color = () => bucketColor(bucket.remainingFraction);
    const bar = () => splitBar(bucket.remainingFraction, barWidth);
    const pctText = () => ` ${String(Math.round(bucket.remainingFraction * 100)).padStart(3, " ")}%`;
    const resetText = () => {
      const countdown = formatResetCountdown(bucket.resetTime);
      return countdown ? ` (${countdown})` : "";
    };

    return (
      <box flexDirection="row" width="100%" height={1} flexShrink={0} overflow="hidden">
        <text fg={ctx.theme.text.muted} flexShrink={0} wrapMode="none">
          {windowTag(bucket.window)}
        </text>
        <Show when={bar().filled.length > 0}>
          <text fg={color()} flexShrink={0} wrapMode="none">
            {bar().filled}
          </text>
        </Show>
        <Show when={bar().empty.length > 0}>
          <text fg={ctx.theme.text.base} flexShrink={0} wrapMode="none">
            {bar().empty}
          </text>
        </Show>
        <text fg={color()} flexShrink={0} wrapMode="none">
          {pctText()}
        </text>
        <Show when={resetText().length > 0}>
          <text fg={ctx.theme.text.muted} flexGrow={1} wrapMode="none" truncate>
            {resetText()}
          </text>
        </Show>
      </box>
    );
  };

  if (props.compact) {
    return (
      <box
        flexDirection="column"
        width="100%"
        height={COMPACT_QUOTA_HEIGHT}
        minHeight={COMPACT_QUOTA_HEIGHT}
        maxHeight={COMPACT_QUOTA_HEIGHT}
        flexShrink={0}
        overflow="hidden"
      >
        <Show
          when={visibleGroups().length > 0}
          fallback={
            <text
              fg={
                props.quota.status === "error" ? ctx.theme.text.feedback.warning.base : ctx.theme.text.muted
              }
              wrapMode="none"
              truncate
            >
              {emptyMessage()}
            </text>
          }
        >
          <For each={visibleGroups()}>
            {(group) => (
              <box
                flexDirection="column"
                width="100%"
                height={3}
                minHeight={3}
                maxHeight={3}
                flexShrink={0}
                overflow="hidden"
              >
                <text fg={ctx.theme.text.base} wrapMode="none" truncate>
                  <b>{group.name}</b>
                </text>
                <For each={group.buckets.slice(0, 2)}>{(bucket) => renderBucketRow(bucket, 10)}</For>
              </box>
            )}
          </For>
        </Show>
      </box>
    );
  }

  return (
    <box flexDirection="column" width="100%" gap={1}>
      <Show
        when={visibleGroups().length > 0}
        fallback={
          <text
            fg={props.quota.status === "error" ? ctx.theme.text.feedback.warning.base : ctx.theme.text.muted}
            wrapMode="none"
            truncate
          >
            {emptyMessage()}
          </text>
        }
      >
        <For each={visibleGroups()}>
          {(group) => (
            <box flexDirection="column" width="100%" flexShrink={0}>
              <text fg={ctx.theme.text.base} wrapMode="none" truncate>
                <b>{group.name}</b>
              </text>
              <Show when={group.description}>
                <text fg={ctx.theme.text.faint} wrapMode="none" truncate>
                  {group.description}
                </text>
              </Show>
              <For each={group.buckets}>{(bucket) => renderBucketRow(bucket, 16)}</For>
            </box>
          )}
        </For>
      </Show>
    </box>
  );
}
