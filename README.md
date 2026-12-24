# opencode-agy-acp-binding

面向 OpenCode V2 的 Antigravity CLI（`agy acp`）服务端与 TUI 插件绑定，注册 `antigravity` Provider。

## 核心特性

- **零硬编码动态模型目录与思考等级映射**
  - 所有模型列表与订阅等级均由本地 `agy` 动态查询，不硬编码模型信息。
  - 启动时优先加载本地磁盘缓存，确保 `opencode models` 与 `/models` 立即可选；后台异步刷新最新列表并自动热更新。
  - 冷启动无缓存时，面板明确展示「模型列表正在加载...」，首次对话自动等待真实模型列表加载完成；刷新失败时保留已有缓存。
  - 自动将同一模型下的不同思考等级归并映射为 OpenCode 原生模型变体（如 `low` / `medium` / `high` / `xhigh`），支持原地切换而不重建会话。

- **保缓存的 Agent 抽象与全量工具注册**
  - 初始化时注册全量已知 OpenCode 工具，运行期出现新工具时自动热注册；根据当前 Agent 模式（如 `plan` / `build` 或自定义 Agent）在运行时门控可用工具。
  - 静态基础提示词仅在新建会话时注入一次，后续的 Agent 模式切换、工具权限变化及动态规则（如子目录 `AGENTS.md`）全部以 `<opencode-meta-update>` 增量追加，切换 Agent 不会重建 `agy` 会话，持续保留 Prompt Cache。

- **工具调用粒度的即时插话与上下文注入**
  - 在多步工具调用期间，用户中途追加的新消息、`<background-result>` 以及新加载的 `AGENTS.md` 或 Agent 切换，会直接搭车附带在当前工具调用的返回结果中，让模型在下一步立即响应和转向。

- **完整会话生命周期支持（Compact / Revert / Unrevert / Fork）**
  - **Compact**：辅助压缩通道优先直接从当前会话原生分支继承缓存生成摘要；压缩生效后平滑切至干净会话并重置 Meta 基线。
  - **Revert & Unrevert**：回退或修改历史时重建干净会话以防残留记忆污染，同时短期保留回退前锚点，取消回退时可直接恢复原会话与缓存。
  - **Fork**：末端分叉使用原生 `session/fork` 继承历史、缓存与 Meta 状态；历史中段分叉自动重建干净会话，避免带入分叉点之后的未来记忆。

- **权威上下文水位与 `agy` 自动压缩检测**
  - 以 `agy` 实时上报的真实上下文占用量与窗口上限为准校准每步用量，避免上下文显示归零、跳变或重复统计缓存。
  - 实时检测 `agy` 内部发生的静默自动压缩，立即通过 TUI Toast、右侧面板与协议监视器显式告知压缩前后变化，并在下一步自动重申当前 Agent 模式与关键规则。

- **右侧 TUI Antigravity 面板与协议传输可视化**
  - **右侧常驻边栏**：展示账号、订阅等级、模型加载状态、各模型组 5h/7d 额度进度条与倒计时、真实上下文与缓存命中率，以及最近实时收发简流。
  - **专属详情面板（`/agy`）**：
    - `总览`（`1`）：完整账号与订阅信息、动态模型与思考等级映射表、详细额度条、当前会话绑定指标，`r` 手动刷新。
    - `协议监视`（`2`）：实时可视化 OpenCode 发给 `agy` 的所有请求与 `agy` 返回的所有响应（覆盖 ACP 与 MCP 双通道），自动归并高频流式文本与思考分块、自动脱敏，支持 `j`/`k` 选择查看完整报文、`a` 切换范围、`c` 过滤通道、`p` 暂停、`x` 清空、`f` 全屏。

- **复用本机 CLI 登录态**
  - 不在插件内接管认证流程，直接使用终端 `agy login` 完成的登录状态；未登录时在面板和提示中引导运行 `agy login`。

## 环境要求

1. 安装 Antigravity CLI（`agy >= 1.5.10`）并在终端完成登录：

   ```bash
   agy login
   ```
2. OpenCode V2（`>= 2.6`）与 Node.js（`>= 22`）。

## 安装与接入 OpenCode

### 方式一：通过 OpenCode CLI 直接安装（推荐）

固定当前版本（需手动 `opencode plugin update` 更新）：

```bash
opencode plugin add github:creeper5820/opencode-agy-acp-binding
```

或跟随 `main` 分支自动更新：

```bash
opencode plugin add github:creeper5820/opencode-agy-acp-binding#main
```

### 方式二：在配置文件中声明

在 `~/.config/opencode/opencode.jsonc`（或项目级 `opencode.jsonc`）的 `plugins` 中加入：

```jsonc
{
  "plugins": ["github:creeper5820/opencode-agy-acp-binding#main"]
}
```

### 方式三：本地源码目录（开发调试）

```bash
git clone https://github.com/creeper5820/opencode-agy-acp-binding.git
cd opencode-agy-acp-binding
pnpm install
```

在 `opencode.jsonc` 中指向本地目录即可：

```jsonc
{
  "plugins": ["/path/to/opencode-agy-acp-binding"]
}
```

### 开始使用

安装完成后即可在 `/models`（或 `opencode models`）中选择 `antigravity/*` 模型与思考等级；在会话中输入 `/agy` 可打开或关闭完整监视面板。

## 架构分层

项目采用严格单向依赖与按特性隔离的分层结构，由 `pnpm check:boundaries` 自动校验零越界与零循环依赖：

```text
src/
├─ shared/    # 契约、常量、领域类型与 RPC 定义（./rpc）
├─ acp/       # agy CLI 探测、登录态/额度查询、ACP JSON-RPC 传输、发现与插件安装
├─ bridge/    # 本地 HTTP MCP Bridge、全量/热注册、Agent 模式门控、权限白名单与搭车回传
├─ core/      # 彼此完全独立的特性内核（catalog / meta / sync / telemetry / tracer）
├─ provider/  # OpenCode V2 服务端接入与 AI SDK LanguageModelV3 薄适配层
└─ tui/       # OpenTUI Solid 右侧边栏与 /agy 面板（./tui，仅依赖 shared 契约）
```

## 开发与校验命令

```bash
pnpm tidy        # Biome 一键格式化与自动修复
pnpm check       # Biome 静态检查 + 严格 TypeScript 类型检查（Server & TUI）+ 依赖边界检查
pnpm test        # 运行单元测试
pnpm test:live   # 使用本机 agy CLI + gemini-helium 运行真实端到端联调测试
pnpm bundle      # 构建 ESM 产物与类型声明
```

## License

[MIT](./LICENSE)
