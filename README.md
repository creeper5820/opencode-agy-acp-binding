<div align="center">

<picture>
  <img src="https://assets.creeper5820.com/opencode-agy-acp-binding/banner.png" alt="反重力协议绑定 // opencode-agy-acp-binding" width="100%" />
</picture>

<br />
<br />

[![构建校验](https://img.shields.io/github/actions/workflow/status/creeper5820/opencode-agy-acp-binding/ci.yml?branch=main&style=flat-square&label=%E6%9E%84%E5%BB%BA%E6%A0%A1%E9%AA%8C&labelColor=0a0507&color=22c55e)](https://github.com/creeper5820/opencode-agy-acp-binding/actions/workflows/ci.yml)
[![开源协议](https://img.shields.io/badge/%E5%BC%80%E6%BA%90%E5%8D%8F%E8%AE%AE-MIT-d91926.svg?style=flat-square&labelColor=0a0507)](./LICENSE)
[![宿主环境](https://img.shields.io/badge/%E5%AE%BF%E4%B8%BB%E7%8E%AF%E5%A2%83-OpenCode%20V2%20%E2%89%A5%202.6-ff8c00.svg?style=flat-square&labelColor=0a0507)](https://opencode.ai)
[![底层终端](https://img.shields.io/badge/%E5%BA%95%E5%B1%82%E7%BB%88%E7%AB%AF-agy%20%E2%89%A5%201.5.10-d91926.svg?style=flat-square&labelColor=0a0507)](#sec-03)
[![运行环境](https://img.shields.io/badge/%E8%BF%90%E8%A1%8C%E7%8E%AF%E5%A2%83-Node.js%20%E2%89%A5%2022-22c55e.svg?style=flat-square&labelColor=0a0507)](#sec-03)
[![类型系统](https://img.shields.io/badge/%E7%B1%BB%E5%9E%8B%E7%B3%BB%E7%BB%9F-TypeScript%205.9-ff8c00.svg?style=flat-square&labelColor=0a0507)](./tsconfig.json)
[![代码规范](https://img.shields.io/badge/%E4%BB%A3%E7%A0%81%E8%A7%84%E8%8C%83-Biome-22c55e.svg?style=flat-square&labelColor=0a0507)](./biome.json)

<p align="center">
  <strong>贰号机 // 面向 OpenCode V2 的 Antigravity CLI（<code>agy acp</code>）服务端与终端协议绑定插件，开箱注册 <code>antigravity</code> Provider。</strong>
</p>

<p align="center">
  <strong>简体中文</strong> &nbsp;|&nbsp; <a href="./README.en.md">English</a>
</p>

<p align="center">
  <a href="#sec-01">第壹章 · 核心机能</a> &nbsp;·&nbsp;
  <a href="#sec-02">第贰章 · 终端监视</a> &nbsp;·&nbsp;
  <a href="#sec-03">第叁章 · 部署接入</a> &nbsp;·&nbsp;
  <a href="#sec-04">第肆章 · 系统架构</a> &nbsp;·&nbsp;
  <a href="#sec-05">第伍章 · 开发校验</a>
</p>

</div>

> [!NOTE]
> **零接管认证**：本插件不接管任何认证流程，直接复用你在终端中通过 `agy login` 完成的本机登录态；未登录时会在侧边栏与交互提示中引导完成登录。

<br />

<a id="sec-01"></a>

<picture>
  <img src="https://assets.creeper5820.com/opencode-agy-acp-binding/sec-01.png" alt="第壹章 · 核心机能" width="100%" />
</picture>

### `〔壹〕` 零硬编码动态模型目录与思考等级映射

- **全动态发现**：所有模型列表、能力与订阅等级均由本地 `agy` 动态查询，零硬编码。
- **秒开 + 异步热更新**：启动时优先加载本地磁盘缓存，确保 `opencode models` 与 `/models` 立即可选；后台异步刷新最新列表并自动热更新。
- **优雅降级**：冷启动无缓存时，面板明确展示「模型列表正在加载...」，首次对话自动等待真实列表就绪；刷新失败时保留已有缓存。
- **原生思考变体**：自动将同一模型下的不同思考等级归并映射为 OpenCode 原生变体（如 `low` / `medium` / `high` / `xhigh`），支持原地切换而不重建会话。

### `〔贰〕` 保缓存的 Agent 抽象与全量工具注册

- **全量预注册 + 运行期热注册**：初始化时注册全部已知 OpenCode 工具，运行期出现新工具自动热注册；依据当前 Agent 模式（`plan` / `build` 或自定义 Agent）在运行时精确门控可用工具。
- **增量 Meta 注入**：静态基础提示词仅在新建会话时注入一次；后续的 Agent 切换、工具权限变化及子目录 `AGENTS.md` 均以 `<opencode-meta-update>` 增量追加，**切换 Agent 不重建 `agy` 会话，持续保留 Prompt Cache**。

### `〔叁〕` 工具调用粒度的即时插话与上下文搭车

- 在多步工具调用期间，用户中途追加的新消息、`<background-result>` 以及新加载的 `AGENTS.md` 或 Agent 切换，会直接搭车附带在当前工具调用的返回结果中，让模型在下一步立即响应与转向。

### `〔肆〕` 完整会话生命周期策略矩阵

| 操作                 | 触发场景           | 会话与缓存策略                                                                                   |
| :------------------- | :----------------- | :----------------------------------------------------------------------------------------------- |
| **Compact**          | 触发会话压缩       | 辅助压缩通道优先从当前会话原生分支继承缓存生成摘要；压缩生效后平滑切至干净会话并重置 Meta 基线。 |
| **Revert**           | 回退或修改历史消息 | 重建干净会话以防残留记忆污染，同时短期保留回退前锚点。                                           |
| **Unrevert**         | 取消回退操作       | 命中短期锚点时直接恢复原会话与 Prompt Cache，避免重新预热。                                      |
| **Fork（末端）**     | 从最新消息处分叉   | 使用原生 `session/fork` 继承历史、缓存与 Meta 状态。                                             |
| **Fork（历史中段）** | 从历史中间节点分叉 | 自动重建干净会话，彻底避免带入分叉点之后的未来记忆。                                             |

### `〔伍〕` 权威上下文水位与 `agy` 静默压缩检测

- **精准用量校准**：以 `agy` 实时上报的真实上下文占用量与窗口上限为准校准每步用量，避免上下文显示归零、跳变或重复统计缓存。
- **静默压缩感知**：实时检测 `agy` 内部发生的静默自动压缩，立即通过 TUI Toast、右侧边栏与协议监视器展示压缩前后变化，并在下一步自动重申当前 Agent 模式与关键规则。

<br />

<a id="sec-02"></a>

<picture>
  <img src="https://assets.creeper5820.com/opencode-agy-acp-binding/sec-02.png" alt="第贰章 · 终端与协议监视" width="100%" />
</picture>

- **右侧常驻边栏（`Antigravity`）**：实时展示账号信息、订阅等级、模型目录状态、各模型组 `5h / 7d` 额度进度条与重置倒计时、当前会话上下文水位与缓存命中率，以及最近协议收发简流。
- **专属详情面板（`/agy`）**：
  - **`总览`（`1`）**：完整账号与订阅信息、详细额度条、当前会话绑定指标与动态模型/思考等级映射表。
  - **`协议监视`（`2`）**：实时可视化 OpenCode 与 `agy` 之间 **ACP + MCP 双通道**的所有请求与响应，自动归并高频流式文本/思考分块并自动脱敏，支持逐帧展开查看完整报文。

### 快捷键速查

| 作用域   |          按键          | 功能说明                                         |
| :------- | :--------------------: | :----------------------------------------------- |
| 全局面板 |       `1` / `2`        | 切换 **总览** / **协议监视** 视图                |
| 全局面板 |         `Tab`          | 在总览与协议监视之间快速轮换                     |
| 全局面板 |          `r`           | 手动刷新账号、额度与模型目录                     |
| 全局面板 |          `f`           | 切换全屏 / 侧栏模式                              |
| 全局面板 |          `q`           | 关闭 `/agy` 详情面板                             |
| 协议监视 | `j` / `k` 或 `↑` / `↓` | 上下选择传输帧并查看完整脱敏 Payload             |
| 协议监视 |          `a`           | 切换范围（当前会话 / 全部会话）                  |
| 协议监视 |          `c`           | 轮换通道过滤（`ALL` → `ACP` → `MCP` → `SYSTEM`） |
| 协议监视 |          `p`           | 暂停 / 恢复实时自动跟随最新帧                    |
| 协议监视 |          `x`           | 清空当前范围的协议追踪记录                       |

<br />

<a id="sec-03"></a>

<picture>
  <img src="https://assets.creeper5820.com/opencode-agy-acp-binding/sec-03.png" alt="第叁章 · 部署与接入" width="100%" />
</picture>

### 环境要求

| 依赖项                      |  最低版本   | 说明                                      |
| :-------------------------- | :---------: | :---------------------------------------- |
| **Antigravity CLI (`agy`)** | `>= 1.5.10` | 需在终端预先执行 `agy login` 完成本机登录 |
| **OpenCode V2**             |  `>= 2.6`   | 支持 V2 Provider 与 OpenTUI 插件扩展      |
| **Node.js**                 | `>= 22.0.0` | 运行时与构建校验环境                      |

### 1. 完成本机 CLI 登录

```bash
agy login
```

### 2. 安装并接入 OpenCode

**推荐：通过 OpenCode CLI 一行安装**

```bash
# 跟随 main 分支自动更新（推荐）
opencode plugin add github:creeper5820/opencode-agy-acp-binding#main

# 或固定当前版本（需手动执行 opencode plugin update 更新）
opencode plugin add github:creeper5820/opencode-agy-acp-binding
```

<details>
<summary>其他安装方式（<code>opencode.jsonc</code> 手动声明 / 本地源码调试）</summary>

#### 在配置文件中声明

在 `~/.config/opencode/opencode.jsonc`（或项目级 `opencode.jsonc`）的 `plugins` 中加入：

```jsonc
{
  "plugins": ["github:creeper5820/opencode-agy-acp-binding#main"]
}
```

#### 本地源码目录（开发调试）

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

</details>

### 3. 开始使用

安装完成后，在 `/models`（或终端 `opencode models`）中选择 `antigravity/*` 模型及对应思考等级即可开始对话；在会话中输入 `/agy` 可随时打开或关闭完整监视面板。

<br />

<a id="sec-04"></a>

<picture>
  <img src="https://assets.creeper5820.com/opencode-agy-acp-binding/sec-04.png" alt="第肆章 · 系统架构与依赖边界" width="100%" />
</picture>

项目采用**严格单向依赖**与**按特性隔离**的分层架构，由 `pnpm check:boundaries` 自动校验零越界与零循环依赖。

```mermaid
%%{init: {'theme': 'base', 'flowchart': {'curve': 'stepAfter'}, 'themeVariables': {'primaryColor': '#1a090d', 'primaryTextColor': '#f8f4f0', 'primaryBorderColor': '#d91926', 'lineColor': '#ff8c00', 'secondaryColor': '#241206', 'tertiaryColor': '#091f10', 'edgeLabelBackground': '#0a0507'}}}%%
flowchart LR
  OC["OpenCode V2 Host"]
  TUI["src/tui<br/>OpenTUI 边栏 & /agy 面板"]
  SHARED["src/shared<br/>契约 · 类型 · RPC"]
  PROV["src/provider<br/>Provider 适配 & StatusHub"]
  CORE["src/core<br/>catalog · meta · sync · telemetry · tracer"]
  BRIDGE["src/bridge<br/>本地 HTTP MCP Bridge & 门控"]
  ACP["src/acp<br/>CLI 探测 · 额度 · ACP JSON-RPC"]
  AGY["Antigravity CLI<br/>agy acp"]

  OC <--> PROV
  TUI -. "./rpc" .-> SHARED
  TUI <--> PROV
  PROV --> CORE
  PROV --> BRIDGE
  PROV --> ACP
  PROV --> SHARED
  CORE --> SHARED
  BRIDGE --> SHARED
  ACP --> SHARED
  ACP <-->|"ACP JSON-RPC (stdio)"| AGY
  BRIDGE <-->|"Local HTTP MCP"| AGY
```

### 模块职责

| 目录           |         导出入口          | 职责说明                                                                   |
| :------------- | :-----------------------: | :------------------------------------------------------------------------- |
| `src/shared`   |          `./rpc`          | 跨层契约、常量、领域类型与 TUI/Server RPC 协议定义                         |
| `src/acp`      |             —             | `agy` 二进制探测、登录态/额度查询、ACP JSON-RPC 传输、发现与插件安装       |
| `src/bridge`   |             —             | 本地 HTTP MCP Bridge、全量/热工具注册、Agent 模式门控、权限校验与搭车回传  |
| `src/core`     |             —             | 彼此完全独立的特性内核：`catalog`、`meta`、`sync`、`telemetry`、`tracer`   |
| `src/provider` | `.` / `./sdk-placeholder` | OpenCode V2 服务端接入、会话锁、流映射与 AI SDK `LanguageModelV3` 薄适配层 |
| `src/tui`      |          `./tui`          | OpenTUI Solid 右侧常驻边栏与 `/agy` 面板（仅依赖 `shared` 契约）           |
| `agy-plugin`   |             —             | 注入 `agy` 侧的配套代理配置与 MCP Bridge 转发脚本                          |

<br />

<a id="sec-05"></a>

<picture>
  <img src="https://assets.creeper5820.com/opencode-agy-acp-binding/sec-05.png" alt="第伍章 · 开发与校验" width="100%" />
</picture>

### 常用命令

| 命令                 | 说明                                                                    |
| :------------------- | :---------------------------------------------------------------------- |
| `pnpm tidy`          | Biome 一键格式化与自动修复                                              |
| `pnpm check`         | Biome 静态检查 + 严格 TypeScript 类型检查（Server & TUI）+ 依赖边界校验 |
| `pnpm test`          | 运行全部单元测试（Vitest）                                              |
| `pnpm test:watch`    | 监听模式运行单元测试                                                    |
| `pnpm test:live`     | 使用本机 `agy` CLI 运行真实端到端联调测试                               |
| `pnpm bundle`        | 使用 `tsup` 构建 ESM 产物与类型声明                                     |
| `pnpm release:check` | 发布前全量校验（`check` + `test` + `bundle`）                           |
| `pnpm hooks:install` | 安装 Lefthook Git Hooks                                                 |

> [!TIP]
> 本仓库启用了 Conventional Commits 提交规范校验（如 `feat(tui): ...`、`fix(bridge): ...`、`docs: ...`），提交 PR 前建议先运行 `pnpm release:check` 确保全部检查通过。

---

## 开源许可

本项目基于 [MIT License](./LICENSE) 开源。
