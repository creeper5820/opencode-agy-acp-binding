import { usePlugin } from "@opencode/plugin/tui";
import type { PanelInput } from "@opencode/plugin/tui/context";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import type { SessionBindingSnapshot } from "../../shared/types.js";
import { formatBar, formatCatalogBanner, formatTokens, formatTransition, splitBar } from "../format.js";
import type { BindingTuiStore } from "../store.tsx";
import { QuotaView } from "./quota-view.tsx";
import { WireInspector } from "./wire-inspector.tsx";

type PanelTab = "overview" | "wire";

const HEADER_HEIGHT = 2;
const ACCOUNT_CARD_HEIGHT = 6;
const QUOTA_CARD_HEIGHT = 11;
const SESSION_CARD_HEIGHT = 8;
const MODELS_CARD_HEIGHT = 10;

export function AntigravityPanel(props: { panel: PanelInput; store: BindingTuiStore }) {
  const ctx = usePlugin();
  const [tab, setTab] = createSignal<PanelTab>("wire");

  createEffect(() => {
    const sid = props.panel.sessionID;
    const _locDir = ctx.data.session.get(sid)?.location?.directory;
    void _locDir;
    void props.store.syncStatus(sid);
    void props.store.syncTrace(sid);
  });

  ctx.keymap.layer(() => ({
    commands: [
      { id: "agy.panel.tab.overview", bind: "1", run: () => setTab("overview") },
      { id: "agy.panel.tab.wire", bind: "2", run: () => setTab("wire") },
      {
        id: "agy.panel.tab.toggle",
        bind: "tab",
        run: () => setTab((cur) => (cur === "overview" ? "wire" : "overview")),
      },
      {
        id: "agy.panel.refresh",
        bind: "r",
        run: () => {
          void props.store.refresh("all", props.panel.sessionID);
        },
      },
      {
        id: "agy.panel.fullscreen",
        bind: "f",
        run: () => props.panel.toggleFullscreen(),
      },
      {
        id: "agy.panel.close",
        bind: "q",
        run: () => props.panel.close(),
      },
    ],
  }));

  const status = () => props.store.state.status;
  const session = createMemo<SessionBindingSnapshot | undefined>(
    () => props.store.state.sessions[props.panel.sessionID],
  );
  const banner = createMemo(() => formatCatalogBanner(status().catalog, status().account));
  const activeModels = createMemo(() => status().catalog.models.filter((m) => !m.hidden));

  const tierText = createMemo(() => {
    const tier = status().catalog.tier;
    if (!tier) return "-";
    return tier.id ? `${tier.name} (${tier.id})` : tier.name;
  });

  return (
    <box flexDirection="column" width="100%" height="100%" overflow="hidden" padding={1} gap={1}>
      {/* Header & Tabs (fixed 2 rows) */}
      <box
        flexDirection="column"
        width="100%"
        height={HEADER_HEIGHT}
        minHeight={HEADER_HEIGHT}
        maxHeight={HEADER_HEIGHT}
        flexShrink={0}
        overflow="hidden"
      >
        <box flexDirection="row" width="100%" height={1} overflow="hidden" gap={1}>
          <text fg={ctx.theme.text.base} flexShrink={0} wrapMode="none">
            <b>Antigravity</b>
            {status().catalog.tier ? ` · ★ ${status().catalog.tier!.name}` : ""}
          </text>
          <text fg={ctx.theme.text.feedback[banner().tone].base} flexGrow={1} wrapMode="none" truncate>
            · {banner().text}
            {props.store.refreshing() ? " (刷新中...)" : ""}
          </text>
        </box>
        <text fg={ctx.theme.text.muted} wrapMode="none" truncate>
          [1] 总览 {tab() === "overview" ? "●" : "○"} · [2] 协议监视 {tab() === "wire" ? "●" : "○"} · [r] 刷新
          · [f] 全屏 · [q] 关闭
        </text>
      </box>

      <Show when={tab() === "overview"}>
        <scrollbox width="100%" flexGrow={1} flexBasis={0} minHeight={0}>
          <box flexDirection="column" width="100%" gap={1}>
            {/* Account & Subscription (fixed 6 rows) */}
            <box
              flexDirection="column"
              width="100%"
              height={ACCOUNT_CARD_HEIGHT}
              minHeight={ACCOUNT_CARD_HEIGHT}
              maxHeight={ACCOUNT_CARD_HEIGHT}
              flexShrink={0}
              overflow="hidden"
              border
              borderColor={ctx.theme.border.base}
              paddingX={1}
              paddingY={0}
              title="账号与订阅"
            >
              <text fg={ctx.theme.text.base} wrapMode="none" truncate>
                账号: {status().account.account ?? status().account.message ?? "未知"}
              </text>
              <text fg={ctx.theme.text.muted} wrapMode="none" truncate>
                认证方式: {status().account.methodLabel ?? "-"}
              </text>
              <text fg={ctx.theme.text.muted} wrapMode="none" truncate>
                agy CLI: {status().account.agyVersion ? `v${status().account.agyVersion}` : "-"}
              </text>
              <text
                fg={status().catalog.tier ? ctx.theme.text.feedback.info.base : ctx.theme.text.muted}
                wrapMode="none"
                truncate
              >
                订阅等级: {tierText()}
              </text>
            </box>

            {/* Quotas (fixed 9 rows, scrollable inside) */}
            <box
              flexDirection="column"
              width="100%"
              height={QUOTA_CARD_HEIGHT}
              minHeight={QUOTA_CARD_HEIGHT}
              maxHeight={QUOTA_CARD_HEIGHT}
              flexShrink={0}
              overflow="hidden"
              border
              borderColor={ctx.theme.border.base}
              paddingX={1}
              paddingY={0}
              title="实时额度"
            >
              <scrollbox width="100%" flexGrow={1} minHeight={0}>
                <QuotaView quota={status().quota} />
              </scrollbox>
            </box>

            {/* Current Session State (fixed 8 rows, strictly current sessionID) */}
            <box
              flexDirection="column"
              width="100%"
              height={SESSION_CARD_HEIGHT}
              minHeight={SESSION_CARD_HEIGHT}
              maxHeight={SESSION_CARD_HEIGHT}
              flexShrink={0}
              overflow="hidden"
              border
              borderColor={ctx.theme.border.base}
              paddingX={1}
              paddingY={0}
              title="当前会话绑定状态"
            >
              <Show
                when={session()}
                fallback={
                  <>
                    <text fg={ctx.theme.text.muted} wrapMode="none" truncate>
                      状态: 当前会话尚未绑定 Antigravity 模型
                    </text>
                    <text fg={ctx.theme.text.faint} wrapMode="none" truncate>
                      模型: -
                    </text>
                    <text fg={ctx.theme.text.faint} wrapMode="none" truncate>
                      agySessionId: - · Meta Append #0
                    </text>
                    <text fg={ctx.theme.text.faint} wrapMode="none" truncate>
                      上下文: {formatBar(0, 18)} -- / -- (0%)
                    </text>
                    <text fg={ctx.theme.text.faint} wrapMode="none" truncate>
                      缓存命中: --
                    </text>
                    <text fg={ctx.theme.text.faint} wrapMode="none" truncate>
                      自动压缩: 0 次
                    </text>
                  </>
                }
              >
                {(s: () => SessionBindingSnapshot) => {
                  const c = () => s().context;
                  const usedFraction = () => (c().size > 0 ? c().used / c().size : 0);
                  const ctxBar = () => splitBar(usedFraction(), 18);
                  const ctxBarColor = () => {
                    const f = usedFraction();
                    if (f >= 0.85) return ctx.theme.text.feedback.error.base;
                    if (f >= 0.6) return ctx.theme.text.feedback.warning.base;
                    return ctx.theme.text.feedback.info.base;
                  };
                  const acText = () => {
                    const ac = c().lastAutoCompact;
                    if (!ac) return "自动压缩: 0 次";
                    return `⚠ 最近自动压缩: ${formatTokens(ac.fromTokens)} → ${formatTokens(ac.toTokens)} (共 ${c().autoCompactCount} 次)`;
                  };
                  return (
                    <>
                      <text fg={ctx.theme.text.base} wrapMode="none" truncate>
                        Agent: {s().agent ?? "default"} · 状态: {formatTransition(s().lastTransition)} · 活动:{" "}
                        {s().activity}
                      </text>
                      <text fg={ctx.theme.text.muted} wrapMode="none" truncate>
                        模型: {s().modelId ?? "-"}
                        {s().thoughtLevel ? `#${s().thoughtLevel}` : ""} → agy: {s().rawAgyModelId ?? "-"}
                      </text>
                      <text fg={ctx.theme.text.muted} wrapMode="none" truncate>
                        agySessionId: {s().agySessionId ?? "-"} · Meta Append #{s().metaSeq}
                      </text>
                      <box flexDirection="row" width="100%" height={1} flexShrink={0} overflow="hidden">
                        <text fg={ctx.theme.text.muted} flexShrink={0} wrapMode="none">
                          {"上下文: "}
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
                          {` ${formatTokens(c().used)} / ${formatTokens(c().size)} (${c().percent}%)`}
                        </text>
                      </box>
                      <text fg={ctx.theme.text.feedback.success.base} wrapMode="none" truncate>
                        缓存命中: {c().cacheHitRate}% (本轮 {formatTokens(c().lastCacheReadTokens)}/
                        {formatTokens(c().lastInputTokens)} · 累计 {formatTokens(c().totalCacheReadTokens)}/
                        {formatTokens(c().totalInputTokens)})
                      </text>
                      <text
                        fg={c().lastAutoCompact ? ctx.theme.text.feedback.warning.base : ctx.theme.text.faint}
                        wrapMode="none"
                        truncate
                      >
                        {acText()}
                      </text>
                    </>
                  );
                }}
              </Show>
            </box>

            {/* Dynamic Models & Thinking Variants (fixed 11 rows, scrollable inside) */}
            <box
              flexDirection="column"
              width="100%"
              height={MODELS_CARD_HEIGHT}
              minHeight={MODELS_CARD_HEIGHT}
              maxHeight={MODELS_CARD_HEIGHT}
              flexShrink={0}
              overflow="hidden"
              border
              borderColor={ctx.theme.border.base}
              paddingX={1}
              paddingY={0}
              title={`动态模型目录 (${activeModels().length})`}
            >
              <scrollbox width="100%" flexGrow={1} minHeight={0}>
                <Show
                  when={activeModels().length > 0}
                  fallback={
                    <text fg={ctx.theme.text.feedback.info.base} wrapMode="none" truncate>
                      {status().catalog.phase === "loading" ? "模型列表正在加载..." : "暂无可用模型"}
                    </text>
                  }
                >
                  <For each={activeModels()}>
                    {(model) => (
                      <text fg={ctx.theme.text.base} wrapMode="none" truncate>
                        • {model.name} ({model.id})
                        {model.variants.length > 0
                          ? ` — [${model.variants.map((v) => (v.id === model.defaultVariant ? `${v.id}*` : v.id)).join(", ")}]`
                          : ""}
                      </text>
                    )}
                  </For>
                </Show>
              </scrollbox>
            </box>
          </box>
        </scrollbox>
      </Show>

      <Show when={tab() === "wire"}>
        <WireInspector store={props.store} sessionID={props.panel.sessionID} active={tab() === "wire"} />
      </Show>
    </box>
  );
}
