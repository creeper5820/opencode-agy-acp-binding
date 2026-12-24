import { Plugin } from "@opencode/plugin/tui";
import { Show } from "solid-js";
import { PANEL_NAME, PLUGIN_ID } from "../shared/constants.js";
import { AntigravityPanel } from "./components/panel.tsx";
import { AntigravitySidebar } from "./components/sidebar.tsx";
import { createBindingTuiStore } from "./store.tsx";

export default Plugin.define({
  id: `${PLUGIN_ID}.tui`,
  setup(context) {
    const store = createBindingTuiStore(context);

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "opencode-agy-acp-binding.open-panel",
          title: "Open Antigravity Panel & Wire Inspector",
          description:
            "View Antigravity subscription tier, quota, model status, and real-time ACP/MCP traffic",
          palette: true,
          slash: { name: "agy", aliases: ["antigravity"] },
          run: () => {
            const current = context.ui.panel.current();
            if (current?.name === PANEL_NAME) {
              context.ui.panel.close();
            } else {
              const opened = context.ui.panel.open(PANEL_NAME);
              if (!opened) {
                context.ui.toast.show({
                  title: "Antigravity Panel",
                  message: "请先进入一个会话后再使用 /agy 打开详情面板。",
                  variant: "info",
                });
              }
            }
          },
        },
        {
          id: "opencode-agy-acp-binding.refresh",
          title: "Refresh Antigravity Models & Quota",
          palette: true,
          run: async () => {
            await store.refresh("all");
          },
        },
      ],
    }));

    const stopSidebar = context.ui.slot({
      append: "sidebar.content",
      render: ({ sessionID }) => <AntigravitySidebar store={store} sessionID={sessionID} />,
    });

    const stopPanel = context.ui.slot({
      append: "session.panel",
      render: (panel) => (
        <Show when={panel.name === PANEL_NAME}>
          <AntigravityPanel panel={panel} store={store} />
        </Show>
      ),
    });

    return () => {
      stopPanel();
      stopSidebar();
      store.dispose();
    };
  },
});
