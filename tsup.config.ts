import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    rpc: "src/rpc.ts",
    "sdk-placeholder": "src/provider/sdk-placeholder.ts",
  },
  format: ["esm"],
  dts: true,
  sourcemap: true,
  clean: true,
  target: "node22",
  external: ["@opencode/plugin", "@opencode/plugin/rpc", "@opencode/plugin/tui"],
});
