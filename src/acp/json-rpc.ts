import type { Readable, Writable } from "node:stream";

export class JsonRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "JsonRpcError";
    this.code = code;
    this.data = data;
  }
}

export interface RequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface JsonRpcWireEvent {
  direction: "tx" | "rx";
  kind: "request" | "response" | "notification" | "error";
  id?: string | number;
  method?: string;
  payload: unknown;
  bytes: number;
  durationMs?: number;
}

interface PendingRequest {
  method: string;
  startedAt: number;
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

export class JsonRpcConnection {
  readonly closed: Promise<void>;
  private readonly output: Writable;
  private readonly onWire?: (event: JsonRpcWireEvent) => void;
  private resolveClosed!: () => void;
  private closedState = false;
  private nextId = 1;
  private buffer = "";
  private readonly pending = new Map<number, PendingRequest>();
  private readonly notificationHandlers = new Map<string, Set<(params: any) => void>>();
  private readonly requestHandlers = new Map<string, (params: any) => unknown | Promise<unknown>>();

  constructor(input: Readable, output: Writable, onWire?: (event: JsonRpcWireEvent) => void) {
    this.output = output;
    this.onWire = onWire;
    this.closed = new Promise((resolve) => {
      this.resolveClosed = resolve;
    });

    input.setEncoding("utf8");
    input.on("data", (chunk: string) => this.onData(chunk));
    input.on("end", () => this.close());
    input.on("close", () => this.close());
    input.on("error", (err) => this.close(err));
    output.on("error", (err) => this.close(err));
  }

  get isClosed(): boolean {
    return this.closedState;
  }

  request<T = any>(method: string, params: unknown, opts: RequestOptions = {}): Promise<T> {
    if (this.closedState) return Promise.reject(new Error("JSON-RPC connection closed"));
    if (opts.signal?.aborted) return Promise.reject(new Error(`Request ${method} aborted`));

    const id = this.nextId++;
    const startedAt = Date.now();
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        this.pending.delete(id);
        cleanup();
        reject(new Error(`Request ${method} aborted`));
      };
      if (opts.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          this.pending.delete(id);
          cleanup();
          reject(new Error(`Request ${method} timed out after ${opts.timeoutMs}ms`));
        }, opts.timeoutMs);
      }
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, { method, startedAt, resolve, reject, cleanup });
      this.writeMessage({ jsonrpc: "2.0", id, method, params }, "request", method, id);
    });
  }

  notify(method: string, params: unknown): void {
    if (this.closedState) return;
    this.writeMessage({ jsonrpc: "2.0", method, params }, "notification", method);
  }

  onNotification(method: string, handler: (params: any) => void): () => void {
    let set = this.notificationHandlers.get(method);
    if (!set) {
      set = new Set();
      this.notificationHandlers.set(method, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }

  onRequest(method: string, handler: (params: any) => unknown | Promise<unknown>): void {
    this.requestHandlers.set(method, handler);
  }

  close(reason?: Error): void {
    if (this.closedState) return;
    this.closedState = true;
    const err = reason ?? new Error("JSON-RPC connection closed");
    for (const entry of this.pending.values()) {
      entry.cleanup();
      entry.reject(err);
    }
    this.pending.clear();
    this.resolveClosed();
  }

  private writeMessage(
    msg: Record<string, unknown>,
    kind: JsonRpcWireEvent["kind"],
    method?: string,
    id?: string | number,
    durationMs?: number,
  ): void {
    const serialized = `${JSON.stringify(msg)}\n`;
    const bytes = Buffer.byteLength(serialized, "utf8");
    this.emitWire({ direction: "tx", kind, id, method, payload: msg, bytes, durationMs });
    if (!this.closedState && !this.output.destroyed) {
      this.output.write(serialized);
    }
  }

  private emitWire(event: JsonRpcWireEvent): void {
    try {
      this.onWire?.(event);
    } catch {
      // tracing must never break protocol IO
    }
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let newline = this.buffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline).replace(/\r$/, "");
      this.buffer = this.buffer.slice(newline + 1);
      if (line.trim()) this.onLine(line);
      newline = this.buffer.indexOf("\n");
    }
  }

  private onLine(line: string): void {
    let msg: Record<string, any>;
    try {
      msg = JSON.parse(line) as Record<string, any>;
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    const bytes = Buffer.byteLength(line, "utf8");

    if (typeof msg.method === "string") {
      if (msg.id !== undefined && msg.id !== null) {
        this.emitWire({
          direction: "rx",
          kind: "request",
          id: msg.id,
          method: msg.method,
          payload: msg,
          bytes,
        });
        void this.dispatchRequest(msg);
      } else {
        this.emitWire({ direction: "rx", kind: "notification", method: msg.method, payload: msg, bytes });
        this.dispatchNotification(msg);
      }
      return;
    }

    if (msg.id !== undefined && msg.id !== null) {
      this.dispatchResponse(msg, bytes);
    }
  }

  private dispatchNotification(msg: Record<string, any>): void {
    const set = this.notificationHandlers.get(msg.method);
    if (!set) return;
    for (const handler of [...set]) {
      try {
        handler(msg.params);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  private async dispatchRequest(msg: Record<string, any>): Promise<void> {
    const startedAt = Date.now();
    const handler = this.requestHandlers.get(msg.method);
    if (!handler) {
      this.writeMessage(
        {
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `Method not found: ${msg.method}` },
        },
        "error",
        msg.method,
        msg.id,
        Date.now() - startedAt,
      );
      return;
    }
    try {
      const result = await handler(msg.params);
      this.writeMessage(
        { jsonrpc: "2.0", id: msg.id, result: result ?? null },
        "response",
        msg.method,
        msg.id,
        Date.now() - startedAt,
      );
    } catch (error) {
      const err =
        error instanceof JsonRpcError
          ? {
              code: error.code,
              message: error.message,
              ...(error.data === undefined ? {} : { data: error.data }),
            }
          : { code: -32603, message: error instanceof Error ? error.message : String(error) };
      this.writeMessage(
        { jsonrpc: "2.0", id: msg.id, error: err },
        "error",
        msg.method,
        msg.id,
        Date.now() - startedAt,
      );
    }
  }

  private dispatchResponse(msg: Record<string, any>, bytes: number): void {
    const entry = this.pending.get(Number(msg.id));
    if (!entry) return;
    this.pending.delete(Number(msg.id));
    entry.cleanup();
    const durationMs = Date.now() - entry.startedAt;
    if (msg.error) {
      this.emitWire({
        direction: "rx",
        kind: "error",
        id: msg.id,
        method: entry.method,
        payload: msg,
        bytes,
        durationMs,
      });
      entry.reject(
        new JsonRpcError(
          typeof msg.error.code === "number" ? msg.error.code : -32000,
          typeof msg.error.message === "string" ? msg.error.message : "JSON-RPC error",
          msg.error.data,
        ),
      );
      return;
    }
    this.emitWire({
      direction: "rx",
      kind: "response",
      id: msg.id,
      method: entry.method,
      payload: msg,
      bytes,
      durationMs,
    });
    entry.resolve(msg.result);
  }
}
