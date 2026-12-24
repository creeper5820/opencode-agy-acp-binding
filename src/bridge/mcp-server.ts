import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type Server as HttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { Server as McpServer } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  isInitializeRequest,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import Ajv, { type ValidateFunction } from "ajv";
import { AGY_PLUGIN_NAME } from "../shared/constants.js";
import type { BridgeToolDef, ToolOutcome } from "../shared/types.js";
import type { PendingTools } from "./pending-tools.js";
import { toolSignature } from "./tool-signature.js";

const TOOL_SUMMARY_KEY = "toolSummary";

export interface McpWireEvent {
  direction: "rx" | "tx";
  kind: "request" | "response" | "error";
  method: string;
  toolName?: string;
  status: "ok" | "pending" | "denied" | "error";
  summary: string;
  payload: unknown;
  bytes: number;
  durationMs?: number;
}

export interface McpBridgeStartOptions {
  tools: BridgeToolDef[];
  activeTools?: ReadonlySet<string>;
  agentMode?: string;
  pending: PendingTools;
  log?: (msg: string) => void;
  onWire?: (event: McpWireEvent) => void;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function stripToolSummary(input: unknown): Record<string, unknown> {
  if (!isPlainRecord(input)) return {};
  if (TOOL_SUMMARY_KEY in input) {
    const { [TOOL_SUMMARY_KEY]: _omitted, ...rest } = input;
    return rest;
  }
  return input;
}

function tokenMatches(header: string | undefined, token: string): boolean {
  const prefix = "Bearer ";
  if (!header?.startsWith(prefix)) return false;
  const given = Buffer.from(header.slice(prefix.length));
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

function buildErrorResult(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true };
}

function buildToolContent(outcome: ToolOutcome) {
  const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
    { type: "text", text: outcome.text },
  ];

  for (const img of outcome.images ?? []) {
    content.push({ type: "image", data: img.data, mimeType: img.mimeType });
  }
  if (outcome.piggyback) {
    for (const block of outcome.piggyback.textBlocks) {
      content.push({ type: "text", text: block });
    }
    for (const img of outcome.piggyback.images ?? []) {
      content.push({ type: "image", data: img.data, mimeType: img.mimeType });
    }
  }

  return {
    content,
    ...(outcome.isError ? { isError: true } : {}),
  };
}

/**
 * Local 127.0.0.1 HTTP MCP Server bridging OpenCode tools into `agy`.
 *
 * Key properties:
 * - Registers the full known tool catalog up-front and supports hot-registering
 *   newly discovered tools mid-session without restarting `agy`.
 * - Enforces runtime Agent mode gating via `setActiveTools(names, agentMode)` so
 *   switching Agents never recreates the `agy` session or invalidates Prompt Cache.
 * - Supports piggybacking steered user messages and `<opencode-meta-update>` blocks
 *   directly onto MCP `tools/call` responses for immediate reaction.
 */
export class McpBridge {
  readonly token: string;
  url = "";

  private readonly ajv: Ajv;
  private readonly registry = new Map<string, BridgeToolDef>();
  private readonly validators = new Map<string, ValidateFunction>();
  private readonly pending: PendingTools;
  private readonly log?: (msg: string) => void;
  private readonly onWire?: (event: McpWireEvent) => void;

  private activeTools: Set<string>;
  private agentMode: string;
  private current: { mcp: McpServer; transport: StreamableHTTPServerTransport };
  private http!: HttpServer;
  private clientSeen = false;
  private waiters: Array<(connected: boolean) => void> = [];
  private closed = false;

  private constructor(token: string, opts: McpBridgeStartOptions) {
    this.token = token;
    this.pending = opts.pending;
    this.log = opts.log;
    this.onWire = opts.onWire;
    this.ajv = new Ajv({ strict: false, allErrors: true });
    this.agentMode = opts.agentMode ?? "default";
    this.activeTools = new Set(opts.activeTools ?? opts.tools.map((t) => t.name));

    this.registerTools(opts.tools);
    this.current = this.createMcpPair();
  }

  static async start(opts: McpBridgeStartOptions): Promise<McpBridge> {
    const token = randomBytes(32).toString("hex");
    const bridge = new McpBridge(token, opts);
    await bridge.current.mcp.connect(bridge.current.transport);

    bridge.http = createServer((req, res) => {
      void bridge.handle(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      bridge.http.once("error", reject);
      bridge.http.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = bridge.http.address() as AddressInfo;
    bridge.url = `http://127.0.0.1:${addr.port}/mcp`;
    return bridge;
  }

  /**
   * Registers any tools not yet present in the bridge (hot-registration).
   * Returns newly added tool definitions so callers can announce them via meta-append.
   */
  registerTools(tools: readonly BridgeToolDef[]): BridgeToolDef[] {
    const added: BridgeToolDef[] = [];
    for (const tool of tools) {
      const existed = this.registry.has(tool.name);
      this.registry.set(tool.name, tool);
      if (!existed) added.push(tool);
      try {
        const { $schema: _ignored, ...schema } = tool.inputSchema;
        this.validators.set(tool.name, this.ajv.compile(schema));
      } catch (error) {
        this.log?.(
          `schema for tool ${tool.name} could not be compiled; accepting arbitrary input: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return added;
  }

  getRegisteredToolNames(): string[] {
    return [...this.registry.keys()].sort();
  }

  setActiveTools(names: ReadonlySet<string>, agentMode?: string): void {
    this.activeTools = new Set(names);
    if (agentMode !== undefined) this.agentMode = agentMode;
  }

  private emitWire(event: McpWireEvent): void {
    try {
      this.onWire?.(event);
    } catch {
      // tracing must never break tool calls
    }
  }

  private createMcpPair(): { mcp: McpServer; transport: StreamableHTTPServerTransport } {
    const mcp = new McpServer({ name: AGY_PLUGIN_NAME, version: "0.1.0" }, { capabilities: { tools: {} } });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomBytes(16).toString("hex"),
      enableJsonResponse: true,
    });

    mcp.setRequestHandler(ListToolsRequestSchema, async () => {
      this.markClient();
      const tools = [...this.registry.values()]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((t) => ({
          name: t.name,
          ...(t.description === undefined ? {} : { description: t.description }),
          inputSchema: t.inputSchema,
        }));
      const payload = { toolCount: tools.length, tools: tools.map((t) => t.name) };
      this.emitWire({
        direction: "tx",
        kind: "response",
        method: "tools/list",
        status: "ok",
        summary: `registered ${tools.length} tools`,
        payload,
        bytes: Buffer.byteLength(JSON.stringify(tools), "utf8"),
      });
      return { tools };
    });

    mcp.setRequestHandler(CallToolRequestSchema, async (request) => {
      const startedAt = Date.now();
      const name = request.params.name;
      const input = stripToolSummary(request.params.arguments ?? {});
      const inputPayload = { name, arguments: input };
      const inputBytes = Buffer.byteLength(JSON.stringify(inputPayload), "utf8");

      this.emitWire({
        direction: "rx",
        kind: "request",
        method: `tools/call(${name})`,
        toolName: name,
        status: "pending",
        summary: `${name} (${inputBytes}B)`,
        payload: inputPayload,
        bytes: inputBytes,
      });

      const toolDef = this.registry.get(name);
      if (!toolDef) {
        const hasExecute = this.registry.has("execute") && this.activeTools.has("execute");
        const hint = hasExecute
          ? '. If this is a Code Mode tool, call "execute" and use search(...) to look up its path under tools.*.'
          : "";
        const msg = `Unknown OpenCode tool: ${name}${hint}`;
        this.emitWire({
          direction: "tx",
          kind: "error",
          method: `tools/call(${name})`,
          toolName: name,
          status: "denied",
          summary: `unknown tool "${name}"`,
          payload: { isError: true, text: msg },
          bytes: Buffer.byteLength(msg, "utf8"),
          durationMs: Date.now() - startedAt,
        });
        return buildErrorResult(msg);
      }

      if (!this.activeTools.has(name)) {
        this.pending.abandon(name, input);
        const msg = `Tool "${name}" is not available in current agent mode "${this.agentMode}". Respect the active mode constraints.`;
        this.emitWire({
          direction: "tx",
          kind: "error",
          method: `tools/call(${name})`,
          toolName: name,
          status: "denied",
          summary: `gated in mode "${this.agentMode}"`,
          payload: { isError: true, agentMode: this.agentMode, text: msg },
          bytes: Buffer.byteLength(msg, "utf8"),
          durationMs: Date.now() - startedAt,
        });
        return buildErrorResult(msg);
      }

      const validate = this.validators.get(name);
      if (validate && !validate(input)) {
        const detail = this.ajv.errorsText(validate.errors);
        this.log?.(`invalid input for ${name}: ${detail}`);
        this.pending.abandon(name, input);
        const sig = toolSignature(toolDef);
        const hint = sig === name ? "" : `. Expected arguments: ${sig}`;
        const msg = `Invalid input for OpenCode tool ${name}: ${detail}${hint}`;
        this.emitWire({
          direction: "tx",
          kind: "error",
          method: `tools/call(${name})`,
          toolName: name,
          status: "error",
          summary: `invalid args: ${detail}`,
          payload: { isError: true, text: msg },
          bytes: Buffer.byteLength(msg, "utf8"),
          durationMs: Date.now() - startedAt,
        });
        return buildErrorResult(msg);
      }

      const outcome = await this.pending.claim(name, input);
      const response = buildToolContent(outcome);
      const responseBytes = Buffer.byteLength(JSON.stringify(response), "utf8");
      const piggyLabels = outcome.piggyback?.labels ?? [];
      const piggySuffix = piggyLabels.length > 0 ? ` + piggyback(${piggyLabels.join(", ")})` : "";
      this.emitWire({
        direction: "tx",
        kind: outcome.isError ? "error" : "response",
        method: `tools/call(${name})`,
        toolName: name,
        status: outcome.isError ? "error" : "ok",
        summary: `${outcome.isError ? "error" : "ok"} ${responseBytes}B${piggySuffix}`,
        payload: {
          isError: Boolean(outcome.isError),
          text: outcome.text,
          imageCount: (outcome.images?.length ?? 0) + (outcome.piggyback?.images?.length ?? 0),
          ...(outcome.piggyback ? { piggyback: outcome.piggyback.textBlocks } : {}),
        },
        bytes: responseBytes,
        durationMs: Date.now() - startedAt,
      });
      return response;
    });

    return { mcp, transport };
  }

  private async readBody(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!tokenMatches(req.headers.authorization, this.token)) {
      res.writeHead(401, { "Content-Type": "text/plain" }).end("Unauthorized");
      return;
    }
    try {
      let parsed: unknown;
      if (req.method === "POST") {
        try {
          parsed = JSON.parse(await this.readBody(req));
        } catch {
          res.writeHead(400, { "Content-Type": "text/plain" }).end("Invalid JSON");
          return;
        }
        const messages = Array.isArray(parsed) ? parsed : [parsed];
        if (messages.some((m) => isInitializeRequest(m)) && this.current.transport.sessionId !== undefined) {
          const old = this.current;
          this.current = this.createMcpPair();
          await this.current.mcp.connect(this.current.transport);
          this.log?.("MCP client re-initialized; replaced transport");
          void old.mcp.close().catch(() => {});
        }
      }
      await this.current.transport.handleRequest(req, res, parsed);
    } catch (error) {
      this.log?.(`bridge request failed: ${error instanceof Error ? error.message : String(error)}`);
      if (!res.headersSent) res.writeHead(500).end();
    }
  }

  private markClient(): void {
    this.clientSeen = true;
    const waiters = this.waiters;
    this.waiters = [];
    for (const wake of waiters) wake(true);
  }

  waitForClient(timeoutMs: number): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    if (this.clientSeen) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const wake = (connected: boolean) => {
        clearTimeout(timer);
        resolve(connected);
      };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== wake);
        resolve(false);
      }, timeoutMs);
      timer.unref?.();
      this.waiters.push(wake);
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const waiters = this.waiters;
    this.waiters = [];
    for (const wake of waiters) wake(false);
    await this.current.mcp.close().catch(() => {});
    await new Promise<void>((resolve) => {
      this.http.close(() => resolve());
      this.http.closeAllConnections();
    });
  }
}
