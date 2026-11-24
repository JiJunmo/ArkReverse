import { ChatAnthropic } from "@langchain/anthropic";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { ChatOpenAI } from "@langchain/openai";
import { PluginError } from "@arkreverse/plugin-sdk";

export const MODEL_PROVIDERS = ["openai-compatible", "anthropic"] as const;
export type ModelProvider = (typeof MODEL_PROVIDERS)[number];

export interface ModelCapabilities {
  readonly tools: boolean;
  readonly structuredOutput: boolean;
  readonly streaming: boolean;
  readonly usage: boolean;
  readonly tokenCounting: boolean;
}

export interface ModelLimits {
  readonly concurrency: number;
  readonly rpm?: number;
  readonly tpm?: number;
}

export interface ModelProfile {
  readonly id: string;
  readonly revision: number;
  readonly provider: ModelProvider;
  readonly providerId?: string;
  readonly endpoint?: string;
  readonly modelId: string;
  readonly credentialRef: string;
  readonly contextWindow: number;
  readonly maxOutputTokens?: number;
  readonly temperature?: number;
  readonly timeoutMs?: number;
  readonly capabilities: ModelCapabilities;
  readonly limits: ModelLimits;
}

export interface ModelCredentialResolver {
  resolve(credentialRef: string): Promise<string | null>;
}

export function parseModelProfile(value: unknown): ModelProfile {
  if (typeof value !== "object" || value === null) {
    throw new PluginError("INVALID_ARGUMENT", "Model profile must be an object");
  }
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "string" || record.id.length === 0) {
    throw new PluginError("INVALID_ARGUMENT", "Model profile requires an id");
  }
  if (!Number.isInteger(record.revision) || (record.revision as number) < 1) {
    throw new PluginError("INVALID_ARGUMENT", "Model profile revision must be a positive integer");
  }
  if (typeof record.provider !== "string" || !(MODEL_PROVIDERS as readonly string[]).includes(record.provider)) {
    throw new PluginError("INVALID_ARGUMENT", `Unsupported model provider ${String(record.provider)}`);
  }
  const modelId = requireNonEmpty(record.modelId, "modelId");
  const credentialRef = requireNonEmpty(record.credentialRef, "credentialRef");
  const contextWindow = requirePositiveInteger(record.contextWindow, "contextWindow");
  const maxOutputTokens = record.maxOutputTokens == null ? undefined : requirePositiveInteger(record.maxOutputTokens, "maxOutputTokens");
  if (maxOutputTokens !== undefined && maxOutputTokens >= contextWindow) {
    throw new PluginError("INVALID_ARGUMENT", "maxOutputTokens must be smaller than contextWindow");
  }
  const endpoint = optionalString(record.endpoint, "endpoint");
  if (endpoint !== undefined) {
    let parsed: URL;
    try {
      parsed = new URL(endpoint);
    } catch (error) {
      throw new PluginError("INVALID_ARGUMENT", "endpoint must be an absolute URL", { cause: error });
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new PluginError("INVALID_ARGUMENT", "endpoint must use http or https");
    }
  }
  const temperature = optionalNumber(record.temperature, "temperature");
  if (temperature !== undefined && (temperature < 0 || temperature > 2)) {
    throw new PluginError("INVALID_ARGUMENT", "temperature must be between 0 and 2");
  }
  const capabilitiesRaw = typeof record.capabilities === "object" && record.capabilities !== null
    ? record.capabilities as Record<string, unknown>
    : {};
  const capabilities: ModelCapabilities = {
    tools: capabilitiesRaw.tools === true,
    structuredOutput: capabilitiesRaw.structuredOutput === true,
    streaming: capabilitiesRaw.streaming === true,
    usage: capabilitiesRaw.usage === true,
    tokenCounting: capabilitiesRaw.tokenCounting === true,
  };
  const limitsRaw = typeof record.limits === "object" && record.limits !== null
    ? record.limits as Record<string, unknown>
    : {};
  const concurrency = limitsRaw.concurrency === undefined ? 1 : requirePositiveInteger(limitsRaw.concurrency, "limits.concurrency");
  const rpm = optionalNumber(limitsRaw.rpm, "limits.rpm");
  const tpm = optionalNumber(limitsRaw.tpm, "limits.tpm");
  return {
    id: record.id,
    revision: record.revision as number,
    provider: record.provider as ModelProvider,
    ...(record.providerId === undefined ? {} : { providerId: requireNonEmpty(record.providerId, "providerId") }),
    ...(endpoint === undefined ? {} : { endpoint }),
    modelId,
    credentialRef,
    contextWindow,
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(temperature === undefined ? {} : { temperature }),
    ...(record.timeoutMs === undefined ? {} : { timeoutMs: requirePositiveInteger(record.timeoutMs, "timeoutMs") }),
    capabilities,
    limits: {
      concurrency,
      ...(rpm === undefined ? {} : { rpm }),
      ...(tpm === undefined ? {} : { tpm }),
    },
  };
}

export function assertAnalysisCapable(profile: ModelProfile): void {
  if (!profile.capabilities.tools) {
    throw new PluginError("CAPABILITY_DENIED", `Model ${profile.id} does not support tool calling`);
  }
  if (!profile.capabilities.streaming) {
    throw new PluginError("CAPABILITY_DENIED", `Model ${profile.id} does not support streaming`);
  }
}

export async function createChatModel(
  profile: ModelProfile,
  credentials: ModelCredentialResolver,
): Promise<BaseChatModel> {
  const credential = await credentials.resolve(profile.credentialRef);
  if (credential === null || credential.length === 0) {
    throw new PluginError("PROVIDER_AUTH", `Missing credential ${profile.credentialRef}`, {
      details: { profileId: profile.id },
    });
  }
  if (profile.provider === "anthropic") {
    const model = new ChatAnthropic({
      model: profile.modelId,
      apiKey: credential,
      streaming: profile.capabilities.streaming,
      ...(profile.maxOutputTokens === undefined ? {} : { maxTokens: profile.maxOutputTokens }),
      clientOptions: { timeout: profile.timeoutMs ?? 120_000 },
      maxRetries: 2,
      ...(profile.endpoint === undefined ? {} : { anthropicApiUrl: profile.endpoint }),
      ...(profile.temperature === undefined ? {} : { temperature: profile.temperature }),
    });
    const nativeProfile = model.profile;
    Object.defineProperty(model, "profile", { get: () => ({ ...nativeProfile, maxInputTokens: profile.contextWindow }) });
    return model;
  }
  const model = new ChatOpenAI({
    model: profile.modelId,
    apiKey: credential,
    streaming: profile.capabilities.streaming,
    ...(profile.maxOutputTokens === undefined ? {} : { maxTokens: profile.maxOutputTokens }),
    timeout: profile.timeoutMs ?? 120_000,
    maxRetries: 2,
    ...(profile.endpoint === undefined ? {} : { configuration: { baseURL: profile.endpoint } }),
    ...(profile.temperature === undefined ? {} : { temperature: profile.temperature }),
  });
  const nativeProfile = model.profile;
  Object.defineProperty(model, "profile", { get: () => ({ ...nativeProfile, maxInputTokens: profile.contextWindow }) });
  return model;
}

function requireNonEmpty(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new PluginError("INVALID_ARGUMENT", `${field} must be a non-empty string`);
  }
  return value;
}

function requirePositiveInteger(value: unknown, field: string): number {
  if (!Number.isInteger(value) || (value as number) <= 0) {
    throw new PluginError("INVALID_ARGUMENT", `${field} must be a positive integer`);
  }
  return value as number;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.length === 0) {
    throw new PluginError("INVALID_ARGUMENT", `${field} must be a non-empty string`);
  }
  return value;
}

function optionalNumber(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new PluginError("INVALID_ARGUMENT", `${field} must be a finite number`);
  }
  return value;
}
