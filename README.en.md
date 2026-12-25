<div align="center">

<picture>
  <img src="https://assets.creeper5820.com/opencode-agy-acp-binding/banner.png" alt="opencode-agy-acp-binding // UNIT-02" width="100%" />
</picture>

<br />
<br />

[![CI](https://img.shields.io/github/actions/workflow/status/creeper5820/opencode-agy-acp-binding/ci.yml?branch=main&style=flat-square&label=CI&labelColor=0a0507&color=22c55e)](https://github.com/creeper5820/opencode-agy-acp-binding/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/LICENSE-MIT-d91926.svg?style=flat-square&labelColor=0a0507)](./LICENSE)
[![OpenCode](https://img.shields.io/badge/OPENCODE-V2%20%E2%89%A5%202.6-ff8c00.svg?style=flat-square&labelColor=0a0507)](https://opencode.ai)
[![Antigravity CLI](https://img.shields.io/badge/AGY%20CLI-%E2%89%A5%201.5.10-d91926.svg?style=flat-square&labelColor=0a0507)](#requirements)
[![Node.js](https://img.shields.io/badge/NODE.JS-%E2%89%A5%2022-22c55e.svg?style=flat-square&labelColor=0a0507)](#requirements)
[![TypeScript](https://img.shields.io/badge/TYPESCRIPT-5.9-ff8c00.svg?style=flat-square&labelColor=0a0507)](./tsconfig.json)
[![Biome](https://img.shields.io/badge/BIOME-CHECKED-22c55e.svg?style=flat-square&labelColor=0a0507)](./biome.json)

<p align="center">
  <strong>Decoupled OpenCode V2 server &amp; TUI plugin binding for Antigravity CLI (<code>agy acp</code>), registering the <code>antigravity</code> provider out of the box.</strong>
</p>

<p align="center">
  <a href="./README.md">简体中文</a> &nbsp;|&nbsp; <strong>English</strong>
</p>

<p align="center">
  <a href="#01--core-capabilities">01 Capabilities</a> &nbsp;·&nbsp;
  <a href="#02--tui-sidebar--agy-protocol-inspector">02 TUI Inspector</a> &nbsp;·&nbsp;
  <a href="#03--quick-start">03 Quick Start</a> &nbsp;·&nbsp;
  <a href="#04--architecture--module-boundaries">04 Architecture</a> &nbsp;·&nbsp;
  <a href="#05--development--verification">05 Development</a>
</p>

</div>

---

> [!NOTE]
> **Zero Auth Takeover**: This plugin never intercepts or manages authentication. It reuses your local terminal session created via `agy login` and guides you in the sidebar and prompts whenever you are signed out.

## 01 // Core Capabilities

### `[01]` Zero-Hardcoded Dynamic Model Catalog & Thinking-Level Variants

- **Fully Dynamic Discovery**: All model lists, capabilities, and subscription tiers are queried directly from your local `agy` CLI—zero hardcoded model definitions.
- **Instant Startup + Background Refresh**: Loads from local disk cache on startup so `opencode models` and `/models` are immediately available, while refreshing asynchronously in the background with hot updates.
- **Graceful Cold Start**: On cold start without cache, the panel clearly indicates loading status and the first turn waits for the real catalog to settle; refresh failures safely retain the existing cache.
- **Native Thinking Variants**: Automatically groups thinking levels under the same model into native OpenCode variants (`low` / `medium` / `high` / `xhigh`), allowing in-place switching without rebuilding sessions.

### `[02]` Cache-Preserving Agent Abstraction & Full Tool Registry

- **Full Pre-Registration + Hot Registration**: Registers all known OpenCode tools upfront and hot-registers new tools discovered at runtime, gating tool availability dynamically based on the active Agent mode (`plan` / `build` / custom agents).
- **Incremental Meta Injection**: Static base prompts are injected once when a session is created. Subsequent Agent switches, tool permission changes, and dynamically loaded `AGENTS.md` files are appended incrementally via `<opencode-meta-update>`—**switching agents never rebuilds the `agy` session and keeps Prompt Cache warm**.

### `[03]` Mid-Turn Steering & Tool-Call Context Piggybacking

- During multi-step tool execution, newly queued user messages, `<background-result>` payloads, newly loaded `AGENTS.md` instructions, and Agent switches piggyback directly onto the active tool result so the model can react and pivot on the very next step.

### `[04]` Full Session Lifecycle Sync Matrix

| Operation              | Trigger                           | Session & Prompt Cache Strategy                                                                                                                                                                       |
| :--------------------- | :-------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Compact**            | Session compaction                | Auxiliary compaction channel prefers branching natively from the current session to reuse cache while summarizing; once applied, transitions cleanly to a fresh session and resets the Meta baseline. |
| **Revert**             | Rewinding or editing history      | Rebuilds a clean session to prevent stale memory leakage while keeping a short-term anchor to the pre-revert session.                                                                                 |
| **Unrevert**           | Canceling a revert                | Restores the original session and Prompt Cache directly when the short-term anchor is still valid, avoiding cold warm-up.                                                                             |
| **Fork (Tip)**         | Branching from the latest message | Uses native `session/fork` to inherit conversation history, Prompt Cache, and Meta state.                                                                                                             |
| **Fork (Mid-History)** | Branching from an earlier point   | Automatically rebuilds a clean session so future context after the fork point never leaks in.                                                                                                         |

### `[05]` Authoritative Context Watermark & Silent Auto-Compact Detection

- **Accurate Usage Calibration**: Reconciles every step against `agy`'s authoritative context usage and window limit, preventing zeroed-out readings, sudden jumps, or double-counted cache tokens.
- **Silent Compaction Awareness**: Detects silent internal auto-compaction inside `agy` in real time, notifies via TUI toast, sidebar, and Wire Inspector with before/after token counts, and automatically reasserts the active Agent mode and key rules on the next turn.

---

## 02 // TUI Sidebar & `/agy` Protocol Inspector

- **Persistent Right Sidebar (`Antigravity`)**: Displays account info, subscription tier, catalog loading state, `5h / 7d` quota progress bars with reset countdowns per model group, authoritative context usage & cache hit rate, and a compact real-time wire feed.
- **Dedicated Inspector Panel (`/agy`)**:
  - **`Overview` (`1`)**: Full account & subscription details, detailed quota bars, active session binding metrics, and the dynamic model / thinking-variant table.
  - **`Wire Inspector` (`2`)**: Live visualization of every request and response across both **ACP and MCP channels** between OpenCode and `agy`, automatically coalescing high-frequency streaming text/thought chunks and redacting sensitive fields, with per-frame full payload inspection.

### Keybindings

| Scope          |          Key           | Action                                                  |
| :------------- | :--------------------: | :------------------------------------------------------ |
| Panel Global   |       `1` / `2`        | Switch between **Overview** and **Wire Inspector** tabs |
| Panel Global   |         `Tab`          | Toggle between Overview and Wire Inspector              |
| Panel Global   |          `r`           | Manually refresh account, quotas, and model catalog     |
| Panel Global   |          `f`           | Toggle fullscreen / side-panel mode                     |
| Panel Global   |          `q`           | Close the `/agy` inspector panel                        |
| Wire Inspector | `j` / `k` or `↑` / `↓` | Navigate frames and inspect full redacted payloads      |
| Wire Inspector |          `a`           | Toggle scope (current session / all sessions)           |
| Wire Inspector |          `c`           | Cycle channel filter (`ALL` → `ACP` → `MCP` → `SYSTEM`) |
| Wire Inspector |          `p`           | Pause / resume auto-follow on latest frames             |
| Wire Inspector |          `x`           | Clear trace frames for the active scope                 |

---

## 03 // Quick Start

### Requirements

| Dependency                  | Minimum Version | Notes                                            |
| :-------------------------- | :-------------: | :----------------------------------------------- |
| **Antigravity CLI (`agy`)** |   `>= 1.5.10`   | Sign in once via `agy login` in your terminal    |
| **OpenCode V2**             |    `>= 2.6`     | Supports V2 Provider & OpenTUI plugin extensions |
| **Node.js**                 |   `>= 22.0.0`   | Runtime and build/verification toolchain         |

### 1. Sign in with Antigravity CLI

```bash
agy login
```

### 2. Install the Plugin in OpenCode

**Recommended: One-line install via OpenCode CLI**

```bash
# Track the main branch for updates (recommended)
opencode plugin add github:creeper5820/opencode-agy-acp-binding#main

# Or pin to the current commit (update manually via `opencode plugin update`)
opencode plugin add github:creeper5820/opencode-agy-acp-binding
```

<details>
<summary>Alternative installation methods (<code>opencode.jsonc</code> / local source checkout)</summary>

#### Declare in `opencode.jsonc`

Add the plugin to `plugins` in `~/.config/opencode/opencode.jsonc` (or your project-level `opencode.jsonc`):

```jsonc
{
  "plugins": ["github:creeper5820/opencode-agy-acp-binding#main"]
}
```

#### Local Source Directory (Development)

```bash
git clone https://github.com/creeper5820/opencode-agy-acp-binding.git
cd opencode-agy-acp-binding
pnpm install
```

Point `opencode.jsonc` to your local checkout:

```jsonc
{
  "plugins": ["/path/to/opencode-agy-acp-binding"]
}
```

</details>

### 3. Start Using

Once installed, select any `antigravity/*` model and thinking-level variant from `/models` (or `opencode models`). Run `/agy` inside any session to toggle the full Antigravity inspector panel.

---

## 04 // Architecture & Module Boundaries

The codebase enforces **strict unidirectional dependencies** and **feature-isolated modules**, automatically verified for zero boundary violations and zero cycles via `pnpm check:boundaries`.

```mermaid
%%{init: {'theme': 'base', 'flowchart': {'curve': 'stepAfter'}, 'themeVariables': {'primaryColor': '#1a090d', 'primaryTextColor': '#f8f4f0', 'primaryBorderColor': '#d91926', 'lineColor': '#ff8c00', 'secondaryColor': '#241206', 'tertiaryColor': '#091f10', 'edgeLabelBackground': '#0a0507'}}}%%
flowchart LR
  OC["OpenCode V2 Host"]
  TUI["src/tui<br/>OpenTUI Sidebar & /agy Panel"]
  SHARED["src/shared<br/>Contracts · Types · RPC"]
  PROV["src/provider<br/>Provider Adapter & StatusHub"]
  CORE["src/core<br/>catalog · meta · sync · telemetry · tracer"]
  BRIDGE["src/bridge<br/>Local HTTP MCP Bridge & Gating"]
  ACP["src/acp<br/>CLI Probe · Quotas · ACP JSON-RPC"]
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

### Module Responsibilities

| Directory      |       Export Entry        | Responsibility                                                                                              |
| :------------- | :-----------------------: | :---------------------------------------------------------------------------------------------------------- |
| `src/shared`   |          `./rpc`          | Cross-layer contracts, constants, domain types, and TUI/Server RPC schemas                                  |
| `src/acp`      |             —             | `agy` binary discovery, login/quota queries, ACP JSON-RPC transport, and plugin installer                   |
| `src/bridge`   |             —             | Local HTTP MCP Bridge, full/hot tool registry, Agent mode gating, permission checks, and piggyback delivery |
| `src/core`     |             —             | Self-contained feature kernels: `catalog`, `meta`, `sync`, `telemetry`, and `tracer`                        |
| `src/provider` | `.` / `./sdk-placeholder` | OpenCode V2 server integration, session locking, stream mapping, and thin AI SDK `LanguageModelV3` adapter  |
| `src/tui`      |          `./tui`          | OpenTUI Solid right sidebar and `/agy` inspector panel (depends only on `shared` contracts)                 |
| `agy-plugin`   |             —             | Companion agent profiles and MCP Bridge proxy script installed on the `agy` side                            |

---

## 05 // Development & Verification

### Common Scripts

| Command              | Description                                                                      |
| :------------------- | :------------------------------------------------------------------------------- |
| `pnpm tidy`          | Format and auto-fix with Biome                                                   |
| `pnpm check`         | Biome lint + strict TypeScript checks (Server & TUI) + dependency boundary check |
| `pnpm test`          | Run all unit tests (Vitest)                                                      |
| `pnpm test:watch`    | Run unit tests in watch mode                                                     |
| `pnpm test:live`     | Run real end-to-end integration tests against your local `agy` CLI               |
| `pnpm bundle`        | Build ESM bundles and type declarations via `tsup`                               |
| `pnpm release:check` | Full pre-release verification (`check` + `test` + `bundle`)                      |
| `pnpm hooks:install` | Install Lefthook Git hooks                                                       |

> [!TIP]
> This repository enforces Conventional Commits (e.g. `feat(tui): ...`, `fix(bridge): ...`, `docs: ...`). Run `pnpm release:check` before opening a PR.

---

## License

Released under the [MIT License](./LICENSE).
