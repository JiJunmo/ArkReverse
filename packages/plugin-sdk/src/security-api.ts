export type SecurityProviderType = "openai-compatible" | "anthropic";

export interface SecurityProvider {
  readonly id: string;
  readonly name: string;
  readonly type: SecurityProviderType;
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly hasApiKey: boolean;
}

export interface SecurityModel {
  readonly id: string;
  readonly providerId: string;
  readonly name: string;
  readonly modelId: string;
  readonly revision: number;
  readonly contextWindow: number;
  /** Omitted by default: use the provider's output policy. */
  readonly maxOutputTokens?: number;
  readonly temperature: number;
  readonly concurrency: number;
}

export interface SecurityModelSettings {
  readonly providers: readonly SecurityProvider[];
  readonly models: readonly SecurityModel[];
  readonly defaultModelId: string | null;
  readonly credentialStorage: "local-file";
}

export interface SecurityModelSave {
  readonly provider: Omit<SecurityProvider, "hasApiKey"> & { readonly apiKey?: string };
  readonly model: Omit<SecurityModel, "revision">;
  readonly makeDefault?: boolean;
}

export const SECURITY_PLUGIN_METHODS = [
  "models.test", "entries.list", "runs.list", "runs.start", "runs.get", "runs.cancel", "runs.resume", "runs.delete", "runs.report", "runs.evidence", "runs.context", "runs.activity",
  "runs.checkpoints", "runs.metrics",
] as const;

export interface SecurityProjectContext {
  readonly projectHandle: string;
  readonly attachmentEpoch: string;
  readonly snapshotId: string;
  readonly storageRoot: string;
}
