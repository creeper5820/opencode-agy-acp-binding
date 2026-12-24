import { Plugin } from "@opencode/plugin";
import { registerAgyBindingPlugin } from "./provider/register.js";
import { PLUGIN_ID } from "./shared/constants.js";

export { registerAgyBindingPlugin } from "./provider/register.js";
export { BindingRpc } from "./shared/rpc.js";
export type * from "./shared/types.js";

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    return await registerAgyBindingPlugin(ctx);
  },
});
