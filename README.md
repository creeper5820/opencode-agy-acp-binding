# opencode-agy-acp-binding

OpenCode V2 server and TUI plugin binding for Antigravity CLI (`agy acp`).

## Features

- **Zero-Hardcoding Dynamic Model Catalog & Thinking Variants**: Queries models and subscription tier dynamically from `agy`, persists a disk cache for immediate startup selection (`opencode models` / `/models`), refreshes in the background, shows explicit loading states in the panel, and maps thinking levels (`low`, `medium`, `high`, `xhigh`, etc.) to native OpenCode model variants switched in place.
- **Cache-Preserving Agent Abstraction & Full Tool Registry**: Registers the full OpenCode tool catalog up front (with hot-registration for newly added tools) and enforces per-agent runtime tool gating (`plan`, `build`, or custom agents). Agent switches, tool changes, and newly loaded instructions (`AGENTS.md`) are delivered via incremental `<opencode-meta-update>` blocks without recreating the `agy` session.
- **Immediate Tool-Boundary Steering**: Mid-turn user follow-ups, `<background-result>`, and newly appended instructions are piggybacked directly onto the active MCP tool response so the model reacts on the very next inference step.
- **Session Lifecycle Handling**: Supports native tip `session/fork` (inheriting meta state), clean mid-history forks, compaction summaries via side-call forks with baseline reset, revert rebuilds without stale memory leakage, and unrevert anchor recovery.
- **Authoritative Context Meter & Auto-Compact Alerts**: Calibrates OpenCode token usage from `agy`'s authoritative `usage_update`, displays real context occupancy and cache hit rate in the sidebar/panel, detects silent internal `agy` auto-compaction, notifies the user via TUI toast + panel + wire feed, and automatically reaffirms active agent constraints.
- **Right-Side Antigravity Panel & Real-Time Protocol Wire Inspector**: Mounts a compact overview + live wire feed in `sidebar.content` and a full `/agy` session panel (Overview + interactive ACP/MCP Protocol Wire Inspector with filtering, pause, and full redacted payload inspection).
- **Direct CLI Auth**: Reuses your terminal `agy login` session directly without embedding custom login flows.

## Prerequisites

1. Install Antigravity CLI (`agy >= 1.5.10`) and sign in via terminal:

   ```bash
   agy login
   ```
2. OpenCode V2 (`>= 2.6`).

## Setup in OpenCode

Build the package:

```bash
pnpm install
pnpm build
```

Add the local plugin path (or published package name) to your `opencode.jsonc`:

```jsonc
{
  "plugins": ["/path/to/opencode-agy-acp-binding"]
}
```

Open the inspector panel anytime inside a TUI session with `/agy`.

## Architecture

Unidirectional modular layers enforced by `pnpm check:boundaries`:

- `src/shared/` — Contracts, constants, domain types, and RPC schema (`./rpc`).
- `src/acp/` — `agy` CLI probing, login/usage/model queries, ACP JSON-RPC transport, discovery, and plugin installer.
- `src/bridge/` — Local HTTP MCP server, full/hot tool registry, runtime agent mode gating, permission filter, and piggyback delivery.
- `src/core/` — Independent domain features (`catalog`, `meta`, `sync`, `telemetry`, `tracer`) with zero cross-feature imports.
- `src/provider/` — Thin OpenCode V2 server plugin & AI SDK `LanguageModelV3` adapter.
- `src/tui/` — OpenTUI Solid right sidebar, `/agy` panel, quota bars, and real-time wire inspector (`./tui`).

## Development Workflow

```bash
pnpm tidy        # Format & auto-fix via Biome
pnpm check       # Biome lint + strict TypeScript (server & TUI) + boundary & cycle check
pnpm test        # Isolated unit test suite
pnpm test:live   # Live integration test against local agy CLI using gemini-helium
pnpm build       # Bundle ESM & declarations
```
