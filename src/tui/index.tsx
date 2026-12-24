import { Plugin } from "@opencode/plugin/tui";
import { Show } from "solid-js";
import { PANEL_NAME, PLUGIN_ID } from "../shared/constants.js";
import { AntigravityPanel } from "./components/panel.js";
import { AntigravitySidebar } from "./components/sidebar.js";
import { createBindingTuiStore } from "./store.js";

export default Plugin.define({
  id: `${PLUGIN_ID}.tui`,
  setup(context) {
    const store = createBindingTuiStore(context);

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

    const stopCommands = context.ui.slot({
      append: "app",
      render: () => {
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
                  context.ui.panel.open(PANEL_NAME);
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
        return null;
      },
    });

    return () => {
      stopCommands();
      stopPanel();
      stopSidebar();
      store.dispose();
    };
  },
});
