import { usePlugin } from "@opencode/plugin/tui";
import { createEffect, createMemo, For, Show } from "solid-js";
import type { SessionBindingSnapshot } from "../../shared/types.js";
import {
  formatBar,
  formatCatalogBanner,
  formatCompactActivity,
  formatCompactFrame,
  formatTokens,
  formatTransition,
  splitBar,
} from "../format.js";
import type { BindingTuiStore } from "../store.tsx";
import { QuotaView } from "./quota-view.tsx";

/**
 * Fixed-size Antigravity sidebar card:
 * - Outer border: 2 rows (top + bottom)
 * - Account & catalog status: 3 rows
 * - Divider: 1 row
 * - Quota (2 groups x 3 rows): 6 rows
 * - Divider: 1 row
 * - Current session binding (strictly isolated): 4 rows
 * - Divider: 1 row
 * - Wire feed (1 header + 4 frames, strictly current session): 5 rows
 * Total: 23 rows fixed — never resizes or shifts surrounding sidebar sections.
 */
const SIDEBAR_TOTAL_HEIGHT = 23;
const ACCOUNT_HEIGHT = 3;
const SESSION_HEIGHT = 4;
const WIRE_HEADER_HEIGHT = 1;
const WIRE_ROWS_HEIGHT = 4;
const WIRE_SECTION_HEIGHT = WIRE_HEADER_HEIGHT + WIRE_ROWS_HEIGHT;

export function AntigravitySidebar(props: { store: BindingTuiStore; sessionID: string }) {
  const ctx = usePlugin();

  createEffect(() => {
    const sid = props.sessionID;
    // Track reactive session location so re-entering a session across directories re-syncs once ready
    const _locDir = ctx.data.session.get(sid)?.location?.directory;
    void _locDir;
    void props.store.syncStatus(sid);
    void props.store.syncTrace(sid);
  });

  const session = createMemo<SessionBindingSnapshot | undefined>(
    () => props.store.state.sessions[props.sessionID],
  );

  const banner = createMemo(() =>
    formatCatalogBanner(props.store.state.status.catalog, props.store.state.status.account),
  );

  // Strictly isolated to the active sessionID — never falls back to other sessions' traffic
  const recentFrames = createMemo(() => {
    const own = props.store.state.framesBySession[props.sessionID] ?? [];
    const interesting = own.filter((f) => f.method !== "update:available_commands_update");
    return interesting.slice(-WIRE_ROWS_HEIGHT);
  });

  const toneColor = (tone: "info" | "success" | "warning" | "error") => ctx.theme.text.feedback[tone].base;

  const accountLine = createMemo(() => {
    const acc = props.store.state.status.account;
    if (acc.account) {
      return acc.agyVersion ? `${acc.account} · v${acc.agyVersion}` : acc.account;
    }
    return acc.message ?? "Antigravity CLI";
  });

  const tierLine = createMemo(() => {
    const tier = props.store.state.status.catalog.tier;
    return tier ? `★ ${tier.name}` : "Antigravity CLI";
  });

  return (
    <box
      flexDirection="column"
      width="100%"
      height={SIDEBAR_TOTAL_HEIGHT}
      minHeight={SIDEBAR_TOTAL_HEIGHT}
      maxHeight={SIDEBAR_TOTAL_HEIGHT}
      flexShrink={0}
      overflow="hidden"
      border
      borderColor={ctx.theme.border.base}
      paddingX={1}
      paddingY={0}
      title="Antigravity"
    >
      {/* Account & Catalog Status (fixed 3 rows) */}
      <box
        flexDirection="column"
        width="100%"
        height={ACCOUNT_HEIGHT}
        minHeight={ACCOUNT_HEIGHT}
        maxHeight={ACCOUNT_HEIGHT}
        flexShrink={0}
        overflow="hidden"
      >
        <text
          fg={props.store.state.status.catalog.tier ? ctx.theme.text.feedback.info.base : ctx.theme.text.base}
          wrapMode="none"
          truncate
        >
          <b>{tierLine()}</b>
        </text>
        <text fg={ctx.theme.text.muted} wrapMode="none" truncate>
          {accountLine()}
        </text>
        <text fg={toneColor(banner().tone)} wrapMode="none" truncate>
          {banner().text}
        </text>
      </box>

      {/* Divider (fixed 1 row) */}
      <box
        width="100%"
        height={1}
        minHeight={1}
        maxHeight={1}
        flexShrink={0}
        border={["top"]}
        borderColor={ctx.theme.border.base}
      />

      {/* Quotas (fixed 6 rows) */}
      <QuotaView quota={props.store.state.status.quota} compact />

      {/* Divider (fixed 1 row) */}
      <box
        width="100%"
        height={1}
        minHeight={1}
        maxHeight={1}
        flexShrink={0}
        border={["top"]}
        borderColor={ctx.theme.border.base}
      />

      {/* Current Session Context & Cache (fixed 4 rows, strictly current sessionID) */}
      <box
        flexDirection="column"
        width="100%"
        height={SESSION_HEIGHT}
        minHeight={SESSION_HEIGHT}
        maxHeight={SESSION_HEIGHT}
        flexShrink={0}
        overflow="hidden"
      >
        <Show
          when={session()}
          fallback={
            <>
              <text fg={ctx.theme.text.muted} wrapMode="none" truncate>
                <b>Session</b> · 未绑定
              </text>
              <text fg={ctx.theme.text.faint} wrapMode="none" truncate>
                当前会话尚未使用 Antigravity
              </text>
              <text fg={ctx.theme.text.faint} wrapMode="none" truncate>
                Ctx {formatBar(0, 8)} --/--
              </text>
              <text fg={ctx.theme.text.faint} wrapMode="none" truncate>
                Cache --
              </text>
            </>
          }
        >
          {(s: () => SessionBindingSnapshot) => {
            const ctxMetrics = () => s().context;
            const usedFraction = () => (ctxMetrics().size > 0 ? ctxMetrics().used / ctxMetrics().size : 0);
            const ctxBar = () => splitBar(usedFraction(), 8);
            const ctxBarColor = () => {
              const f = usedFraction();
              if (f >= 0.85) return ctx.theme.text.feedback.error.base;
              if (f >= 0.6) return ctx.theme.text.feedback.warning.base;
              return ctx.theme.text.feedback.info.base;
            };
            const fourthLine = () => {
              const m = ctxMetrics();
              const ac = m.lastAutoCompact;
              if (ac) {
                const cachePart = m.lastInputTokens > 0 ? ` · 缓存 ${m.cacheHitRate}%` : "";
                return {
                  text: `⚠ 自动压缩 ${formatTokens(ac.fromTokens)}→${formatTokens(ac.toTokens)}${cachePart}`,
                  fg: ctx.theme.text.feedback.warning.base,
                };
              }
              if (m.lastInputTokens > 0) {
                return {
                  text: `Cache ${m.cacheHitRate}% (${formatTokens(m.lastCacheReadTokens)}/${formatTokens(m.lastInputTokens)})`,
                  fg: ctx.theme.text.feedback.success.base,
                };
              }
              return {
                text: "Cache --",
                fg: ctx.theme.text.faint,
              };
            };
            return (
              <>
                <text fg={ctx.theme.text.base} wrapMode="none" truncate>
                  <b>Session</b> · {s().agent ?? "default"} · {formatTransition(s().lastTransition)}
                </text>
                <text fg={ctx.theme.text.muted} wrapMode="none" truncate>
                  {s().modelId ?? "-"}
                  {s().thoughtLevel ? `#${s().thoughtLevel}` : ""} · #{s().metaSeq} ·{" "}
                  {formatCompactActivity(s().activity)}
                </text>
                <box flexDirection="row" width="100%" height={1} flexShrink={0} overflow="hidden">
                  <text fg={ctx.theme.text.muted} flexShrink={0} wrapMode="none">
                    {"Ctx "}
                  </text>
                  <Show when={ctxBar().filled.length > 0}>
                    <text fg={ctxBarColor()} flexShrink={0} wrapMode="none">
                      {ctxBar().filled}
                    </text>
                  </Show>
                  <Show when={ctxBar().empty.length > 0}>
                    <text fg={ctx.theme.text.base} flexShrink={0} wrapMode="none">
                      {ctxBar().empty}
                    </text>
                  </Show>
                  <text fg={ctx.theme.text.base} flexGrow={1} wrapMode="none" truncate>
                    {` ${formatTokens(ctxMetrics().used)}/${formatTokens(ctxMetrics().size)} (${ctxMetrics().percent}%)`}
                  </text>
                </box>
                <text fg={fourthLine().fg} wrapMode="none" truncate>
                  {fourthLine().text}
                </text>
              </>
            );
          }}
        </Show>
      </box>

      {/* Divider (fixed 1 row) */}
      <box
        width="100%"
        height={1}
        minHeight={1}
        maxHeight={1}
        flexShrink={0}
        border={["top"]}
        borderColor={ctx.theme.border.base}
      />

      {/* Compact Real-Time Wire Feed (fixed 5 rows, strictly current sessionID) */}
      <box
        flexDirection="column"
        width="100%"
        height={WIRE_SECTION_HEIGHT}
        minHeight={WIRE_SECTION_HEIGHT}
        maxHeight={WIRE_SECTION_HEIGHT}
        flexShrink={0}
        overflow="hidden"
      >
        <text fg={ctx.theme.text.muted} wrapMode="none" truncate>
          <b>Wire Feed</b> · /agy 监视器
        </text>
        <box
          flexDirection="column"
          width="100%"
          height={WIRE_ROWS_HEIGHT}
          minHeight={WIRE_ROWS_HEIGHT}
          maxHeight={WIRE_ROWS_HEIGHT}
          flexShrink={0}
          overflow="hidden"
        >
          <Show
            when={recentFrames().length > 0}
            fallback={
              <text fg={ctx.theme.text.faint} wrapMode="none" truncate>
                当前会话暂无协议流量
              </text>
            }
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
                return (
                  <text fg={fg} wrapMode="none" truncate>
                    {formatCompactFrame(frame)}
                  </text>
                );
              }}
            </For>
          </Show>
        </box>
      </box>
    </box>
  );
}
