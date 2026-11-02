export type McpAdapterErrorCode =
  | "INVALID_ARGUMENT"
  | "PERMISSION_DENIED"
  | "NOT_FOUND"
  | "CONFLICT"
  | "INTERNAL";

export interface McpAdapterErrorBody {
  readonly schemaVersion: 1;
  readonly kind: "arkreverse-error";
  readonly code: McpAdapterErrorCode;
  readonly message: string;
  readonly retryable: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
}

export class McpAdapterError extends Error {
  readonly code: McpAdapterErrorCode;
  readonly retryable: boolean;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(
    code: McpAdapterErrorCode,
    message: string,
    options: {
      readonly retryable?: boolean;
      readonly details?: Readonly<Record<string, unknown>>;
      readonly cause?: unknown;
    } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "McpAdapterError";
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.details = options.details;
  }
}

export function normalizeMcpAdapterError(error: unknown): McpAdapterErrorBody {
  const normalized = asMcpAdapterError(error);
  return {
    schemaVersion: 1,
    kind: "arkreverse-error",
    code: normalized.code,
    message: normalized.message,
    retryable: normalized.retryable,
    ...(normalized.details === undefined ? {} : { details: normalized.details }),
  };
}

export function asMcpAdapterError(error: unknown): McpAdapterError {
  if (error instanceof McpAdapterError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (/not found|missing|absent/i.test(message)) return new McpAdapterError("NOT_FOUND", message, { cause: error });
  if (/read.?only|permission|outside the configured|requires (analysis-write|manage)/i.test(message)) {
    return new McpAdapterError("PERMISSION_DENIED", message, { cause: error });
  }
  if (/invalid|must |requires |ambiguous|cursor|unknown option/i.test(message)) {
    return new McpAdapterError("INVALID_ARGUMENT", message, { cause: error });
  }
  return new McpAdapterError("INTERNAL", "ArkReverse MCP request failed", {
    retryable: false,
    details: { reason: message },
    cause: error,
  });
}

export function toolErrorResult(error: unknown): {
  isError: true;
  content: [{ type: "text"; text: string }];
  structuredContent: McpAdapterErrorBody;
} {
  const body = normalizeMcpAdapterError(error);
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(body) }],
    structuredContent: body,
  };
}
