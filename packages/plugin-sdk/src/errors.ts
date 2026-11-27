export const PLUGIN_ERROR_CODES = [
  "INVALID_ARGUMENT",
  "REVISION_CONFLICT",
  "SNAPSHOT_CHANGED",
  "PROJECT_DETACHED",
  "PROJECT_BUSY",
  "CAPABILITY_DENIED",
  "BUDGET_EXHAUSTED",
  "PROVIDER_RATE_LIMIT",
  "PROVIDER_AUTH",
  "PROVIDER_OUTPUT_TRUNCATED",
  "CONTEXT_OVERFLOW",
  "STORAGE_UNAVAILABLE",
  "EVENT_GAP",
  "PLUGIN_NOT_FOUND",
  "HOST_API_MISMATCH",
  "PROTOCOL_ERROR",
  "PAYLOAD_TOO_LARGE",
  "NOT_READY",
  "TIMEOUT",
  "CANCELLED",
  "PLUGIN_CRASHED",
  "RPC_BACKPRESSURE",
] as const;

export type PluginErrorCode = (typeof PLUGIN_ERROR_CODES)[number];

const RETRYABLE_CODES = new Set<PluginErrorCode>([
  "PROVIDER_RATE_LIMIT",
  "STORAGE_UNAVAILABLE",
  "NOT_READY",
  "TIMEOUT",
  "PLUGIN_CRASHED",
  "RPC_BACKPRESSURE",
]);

export interface PluginErrorBody {
  readonly schemaVersion: 1;
  readonly kind: "arkreverse-plugin-error";
  readonly code: PluginErrorCode;
  readonly message: string;
  readonly retryable: boolean;
  readonly requestId?: string | undefined;
  readonly details?: Readonly<Record<string, unknown>> | undefined;
}

export interface PluginErrorOptions {
  readonly retryable?: boolean;
  readonly requestId?: string;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly cause?: unknown;
}

export class PluginError extends Error {
  readonly code: PluginErrorCode;
  readonly retryable: boolean;
  readonly requestId: string | undefined;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(code: PluginErrorCode, message: string, options: PluginErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "PluginError";
    this.code = code;
    this.retryable = options.retryable ?? RETRYABLE_CODES.has(code);
    this.requestId = options.requestId;
    this.details = options.details;
  }
}

export function asPluginError(error: unknown): PluginError {
  if (error instanceof PluginError) return error;
  if (error instanceof Error && error.name === "AbortError") {
    return new PluginError("CANCELLED", "Operation was cancelled", { cause: error });
  }
  const message = error instanceof Error ? error.message : String(error);
  return new PluginError("PROTOCOL_ERROR", message, { cause: error });
}

export function pluginErrorBody(error: unknown, requestId?: string): PluginErrorBody {
  const normalized = asPluginError(error);
  const resolvedRequestId = normalized.requestId ?? requestId;
  return {
    schemaVersion: 1,
    kind: "arkreverse-plugin-error",
    code: normalized.code,
    message: normalized.message,
    retryable: normalized.retryable,
    ...(resolvedRequestId === undefined ? {} : { requestId: resolvedRequestId }),
    ...(normalized.details === undefined ? {} : { details: normalized.details }),
  };
}

export function pluginErrorFromBody(body: PluginErrorBody): PluginError {
  return new PluginError(body.code, body.message, {
    retryable: body.retryable,
    ...(body.requestId === undefined ? {} : { requestId: body.requestId }),
    ...(body.details === undefined ? {} : { details: body.details }),
  });
}
