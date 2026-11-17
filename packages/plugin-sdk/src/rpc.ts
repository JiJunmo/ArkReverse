import { z } from "zod";
import { PLUGIN_ERROR_CODES } from "./errors.js";
import { PluginError } from "./errors.js";
import { issueSummary, PLUGIN_ID_PATTERN } from "./manifest.js";

export const RPC_PROTOCOL_MAJOR = 1;

const MethodSchema = z.string().min(1).max(128).regex(/^[a-zA-Z][a-zA-Z0-9._:-]*$/);

export const PluginErrorBodySchema = z.strictObject({
  schemaVersion: z.literal(1),
  kind: z.literal("arkreverse-plugin-error"),
  code: z.enum(PLUGIN_ERROR_CODES),
  message: z.string().min(1),
  retryable: z.boolean(),
  requestId: z.string().min(1).optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});

export const RpcRequestSchema = z.strictObject({
  type: z.literal("request"),
  protocolMajor: z.number().int().positive(),
  requestId: z.string().min(1).max(128),
  pluginId: z.string().regex(PLUGIN_ID_PATTERN),
  method: MethodSchema,
  attachmentEpoch: z.string().min(1).max(128),
  payload: z.unknown(),
  deadlineMs: z.number().int().positive().optional(),
});

export const RpcCancelSchema = z.strictObject({
  type: z.literal("cancel"),
  protocolMajor: z.number().int().positive(),
  pluginId: z.string().regex(PLUGIN_ID_PATTERN),
  requestId: z.string().min(1).max(128),
});

export const RpcResponseSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    type: z.literal("response"),
    protocolMajor: z.number().int().positive(),
    requestId: z.string().min(1).max(128),
    ok: z.literal(true),
    payload: z.unknown(),
  }),
  z.strictObject({
    type: z.literal("response"),
    protocolMajor: z.number().int().positive(),
    requestId: z.string().min(1).max(128),
    ok: z.literal(false),
    error: PluginErrorBodySchema,
  }),
]);

export const RpcEventSchema = z.strictObject({
  type: z.literal("event"),
  protocolMajor: z.number().int().positive(),
  pluginId: z.string().regex(PLUGIN_ID_PATTERN),
  eventId: z.string().min(1).max(128),
  seq: z.number().int().nonnegative(),
  payload: z.unknown(),
});

export const RpcHelloSchema = z.strictObject({
  type: z.literal("hello"),
  protocolMajor: z.number().int().positive(),
  pluginId: z.string().regex(PLUGIN_ID_PATTERN),
  protocolMinor: z.number().int().nonnegative().default(0),
});

export const RpcReadySchema = z.strictObject({
  type: z.literal("ready"),
  protocolMajor: z.number().int().positive(),
  pluginId: z.string().regex(PLUGIN_ID_PATTERN),
  protocolMinor: z.number().int().nonnegative().default(0),
});

export const RpcShutdownSchema = z.strictObject({
  type: z.literal("shutdown"),
  protocolMajor: z.number().int().positive(),
  pluginId: z.string().regex(PLUGIN_ID_PATTERN),
  reason: z.string().min(1).max(256).optional(),
});

export const RpcMessageSchema = z.union([
  RpcRequestSchema,
  RpcCancelSchema,
  RpcResponseSchema,
  RpcEventSchema,
  RpcHelloSchema,
  RpcReadySchema,
  RpcShutdownSchema,
]);

export type RpcRequest = z.infer<typeof RpcRequestSchema>;
export type RpcCancel = z.infer<typeof RpcCancelSchema>;
export type RpcResponse = z.infer<typeof RpcResponseSchema>;
export type RpcEvent = z.infer<typeof RpcEventSchema>;
export type RpcHello = z.infer<typeof RpcHelloSchema>;
export type RpcReady = z.infer<typeof RpcReadySchema>;
export type RpcShutdown = z.infer<typeof RpcShutdownSchema>;
export type RpcMessage = z.infer<typeof RpcMessageSchema>;

export function parseRpcMessage(input: unknown): RpcMessage {
  const result = RpcMessageSchema.safeParse(input);
  if (!result.success) {
    throw new PluginError("PROTOCOL_ERROR", "RPC message is invalid", {
      details: { issues: issueSummary(result.error) },
      cause: result.error,
    });
  }
  return result.data;
}

export function assertRpcProtocolMajor(protocolMajor: number): void {
  if (protocolMajor !== RPC_PROTOCOL_MAJOR) {
    throw new PluginError(
      "PROTOCOL_ERROR",
      `RPC protocol major ${protocolMajor} is not supported, expected ${RPC_PROTOCOL_MAJOR}`,
      { details: { protocolMajor, expected: RPC_PROTOCOL_MAJOR } },
    );
  }
}
