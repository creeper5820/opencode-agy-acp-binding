import { usePlugin } from "@opencode/plugin/tui";
import type { PanelInput } from "@opencode/plugin/tui/context";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import type { AcpTierInfo, AutoCompactEvent, SessionBindingSnapshot } from "../../shared/types.js";
import { formatBar, formatCatalogBanner, formatTokens, formatTransition } from "../format.js";
import type { BindingTuiStore } from "../store.tsx";
import { QuotaView } from "./quota-view.tsx";
import { WireInspector } from "./wire-inspector.tsx";

type PanelTab = "overview" | "wire";

export function AntigravityPanel(props: { panel: PanelInput; store: BindingTuiStore }) {
  const ctx = usePlugin();
  const [tab, setTab] = createSignal<PanelTab>("wire");

  createEffect(() => {
    void props.store.syncStatus(props.panel.sessionID);
    void props.store.syncTrace();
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
  const session = createMemo(() => props.store.state.sessions[props.panel.sessionID]);
  const banner = createMemo(() => formatCatalogBanner(status().catalog, status().account));
  const activeModels = createMemo(() => status().catalog.models.filter((m) => !m.hidden));

  return (
    <box flexDirection="column" flexGrow={1} minHeight={0} padding={1} gap={1}>
      {/* Header & Tabs */}
      <box flexDirection="column" flexShrink={0}>
        <box flexDirection="row" gap={1}>
          <text fg={ctx.theme.text.base}>
            <b>Antigravity</b>
            {status().catalog.tier ? ` · ★ ${status().catalog.tier!.name}` : ""}
          </text>
          <text fg={ctx.theme.text.feedback[banner().tone].base}>
            · {banner().text}
            {props.store.refreshing() ? " (刷新中...)" : ""}
          </text>
        </box>
        <text fg={ctx.theme.text.muted}>
          [1] 总览 {tab() === "overview" ? "●" : "○"} · [2] 协议监视 {tab() === "wire" ? "●" : "○"} · [r] 刷新
          · [f] 全屏 · [q] 关闭
        </text>
      </box>

      <Show when={tab() === "overview"}>
        <scrollbox flexGrow={1} minHeight={0}>
          <box flexDirection="column" gap={1}>
            {/* Account & Subscription */}
            <box
              flexDirection="column"
              border
              borderColor={ctx.theme.border.base}
              padding={1}
              title="账号与订阅"
            >
              <text fg={ctx.theme.text.base}>
                账号: {status().account.account ?? status().account.message ?? "未知"}
              </text>
              <Show when={status().account.methodLabel}>
                <text fg={ctx.theme.text.muted}>认证方式: {status().account.methodLabel}</text>
              </Show>
              <Show when={status().account.agyVersion}>
                <text fg={ctx.theme.text.muted}>agy CLI: v{status().account.agyVersion}</text>
              </Show>
              <Show when={status().catalog.tier}>
                {(tier: () => AcpTierInfo) => (
                  <text fg={ctx.theme.text.feedback.info.base}>
                    订阅等级: {tier().name}
                    {tier().id ? ` (${tier().id})` : ""}
                  </text>
                )}
              </Show>
            </box>

            {/* Quotas */}
            <box
              flexDirection="column"
              border
              borderColor={ctx.theme.border.base}
              padding={1}
              title="实时额度"
            >
              <QuotaView quota={status().quota} />
            </box>

            {/* Current Session State */}
            <Show when={session()}>
              {(s: () => SessionBindingSnapshot) => {
                const c = () => s().context;
                return (
                  <box
                    flexDirection="column"
                    border
                    borderColor={ctx.theme.border.base}
                    padding={1}
                    title="当前会话绑定状态"
                  >
                    <text fg={ctx.theme.text.base}>
                      Agent: {s().agent ?? "default"} · 状态: {formatTransition(s().lastTransition)} · 活动:{" "}
                      {s().activity}
                    </text>
                    <text fg={ctx.theme.text.muted}>
                      模型: {s().modelId ?? "-"}
                      {s().thoughtLevel ? `#${s().thoughtLevel}` : ""} → agy: {s().rawAgyModelId ?? "-"}
                    </text>
                    <text fg={ctx.theme.text.muted}>
                      agySessionId: {s().agySessionId ?? "-"} · Meta Append #{s().metaSeq}
                    </text>
                    <text fg={ctx.theme.text.base}>
                      上下文: {formatBar(c().size > 0 ? c().used / c().size : 0, 18)} {formatTokens(c().used)}{" "}
                      / {formatTokens(c().size)} ({c().percent}%)
                    </text>
                    <text fg={ctx.theme.text.feedback.success.base}>
                      缓存命中: {c().cacheHitRate}% (本轮 {formatTokens(c().lastCacheReadTokens)}/
                      {formatTokens(c().lastInputTokens)} · 累计 {formatTokens(c().totalCacheReadTokens)}/
                      {formatTokens(c().totalInputTokens)})
                    </text>
                    <Show when={c().lastAutoCompact}>
                      {(ac: () => AutoCompactEvent) => (
                        <text fg={ctx.theme.text.feedback.warning.base}>
                          ⚠ 最近 agy 内部自动压缩: {formatTokens(ac().fromTokens)} →{" "}
                          {formatTokens(ac().toTokens)} (共 {c().autoCompactCount} 次)
                        </text>
                      )}
                    </Show>
                  </box>
                );
              }}
            </Show>

            {/* Dynamic Models & Thinking Variants */}
            <box
              flexDirection="column"
              border
              borderColor={ctx.theme.border.base}
              padding={1}
              title={`动态模型目录 (${activeModels().length})`}
            >
              <Show
                when={activeModels().length > 0}
                fallback={
                  <text fg={ctx.theme.text.feedback.info.base}>
                    {status().catalog.phase === "loading" ? "模型列表正在加载..." : "暂无可用模型"}
                  </text>
                }
              >
                <For each={activeModels()}>
                  {(model) => (
                    <text fg={ctx.theme.text.base}>
                      • {model.name} ({model.id})
                      {model.variants.length > 0
                        ? ` — 思考等级: [${model.variants.map((v) => (v.id === model.defaultVariant ? `${v.id}*` : v.id)).join(", ")}]`
                        : " — 无思考等级变体"}
                    </text>
                  )}
                </For>
              </Show>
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
