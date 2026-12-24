import { APICallError } from "@ai-sdk/provider";
import { JsonRpcError } from "../acp/json-rpc.js";

export type AgyBindingErrorCode =
  | "missing"
  | "too_old"
  | "auth_required"
  | "plugin_install"
  | "bridge_unreachable"
  | "crash"
  | "rate_limited"
  | "empty_reply"
  | "invalid_prompt"
  | "other";

export class AgyBindingError extends Error {
  readonly code: AgyBindingErrorCode;

  constructor(code: AgyBindingErrorCode, message: string, opts?: { cause?: unknown }) {
    super(message, opts);
    this.name = "AgyBindingError";
    this.code = code;
  }
}

export function extractErrorText(error: unknown): string {
  if (error instanceof JsonRpcError && error.data !== undefined) {
    const data = typeof error.data === "string" ? error.data : JSON.stringify(error.data);
    return `${error.message} ${data}`;
  }
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

export function classifyAgyError(error: unknown): AgyBindingError {
  if (error instanceof AgyBindingError) return error;
  const text = extractErrorText(error);

  if (
    /not authenticated|unauthenticated|auth required|please log in|sign in|login required|401\b/i.test(text)
  ) {
    return new AgyBindingError(
      "auth_required",
      'Antigravity CLI is not signed in. Run "agy login" in a terminal, then refresh or retry.',
      { cause: error },
    );
  }

  if (
    /RESOURCE_EXHAUSTED|NON_RETRYABLE_QUOTA_EXCEEDED|quota reached|usage limit reached|rate.?limit|code 429|\b429\b/i.test(
      text,
    )
  ) {
    return new AgyBindingError("rate_limited", text, { cause: error });
  }

  if (/INVALID_ARGUMENT|invalid prompt|prompt.*too long|context.*length|token.*limit/i.test(text)) {
    return new AgyBindingError("invalid_prompt", text, { cause: error });
  }

  if (/connection closed|exited early|EPIPE|ECONNRESET|spawn.*ENOENT/i.test(text)) {
    return new AgyBindingError("crash", `agy process crashed or closed unexpectedly: ${text}`, {
      cause: error,
    });
  }

  return new AgyBindingError("other", text, { cause: error });
}

export function parseRetryAfterMs(text: string): number | undefined {
  const secMatch = /retry(?:\s+after|\s+in)?\s+(\d+(?:\.\d+)?)\s*(?:s|sec|seconds?)/i.exec(text);
  if (secMatch) return Math.round(Number(secMatch[1]) * 1000);
  const minMatch = /retry(?:\s+after|\s+in)?\s+(\d+(?:\.\d+)?)\s*(?:m|min|minutes?)/i.exec(text);
  if (minMatch) return Math.round(Number(minMatch[1]) * 60_000);
  return undefined;
}

/**
 * Converts errors for AI SDK `error` stream parts: wraps remote API/quota/auth
 * errors in `APICallError` so OpenCode classifies them cleanly, while preserving
 * local binding failures as `AgyBindingError`.
 */
export function toStreamError(error: unknown): Error {
  const classified = classifyAgyError(error);
  if (classified.code === "rate_limited") {
    const retryMs = parseRetryAfterMs(classified.message);
    return new APICallError({
      message: classified.message,
      url: "acp://agy/session/prompt",
      requestBodyValues: {},
      statusCode: 429,
      responseHeaders: retryMs ? { "retry-after": String(Math.ceil(retryMs / 1000)) } : undefined,
      isRetryable: false,
    });
  }
  if (classified.code === "auth_required") {
    return new APICallError({
      message: classified.message,
      url: "acp://agy/authenticate",
      requestBodyValues: {},
      statusCode: 401,
      isRetryable: false,
    });
  }
  if (classified.code === "invalid_prompt") {
    return new APICallError({
      message: classified.message,
      url: "acp://agy/session/prompt",
      requestBodyValues: {},
      statusCode: 400,
      isRetryable: false,
    });
  }
  return classified;
}
