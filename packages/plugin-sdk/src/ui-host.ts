import type { PluginCapability } from "./capabilities.js";
import type { SourceTarget } from "./source-target.js";
import type { DomainEvent } from "./tool-contracts.js";

export type PluginTheme = "dark" | "light";

export interface PluginWorkspaceRequestOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface PluginWorkspaceApi {
  request(method: string, payload: unknown, options?: PluginWorkspaceRequestOptions): Promise<unknown>;
  subscribe(listener: (event: DomainEvent) => void): () => void;
  getStatus(): Promise<unknown>;
}

export interface PluginWorkspaceHost {
  readonly api: PluginWorkspaceApi;
  readonly theme: PluginTheme;
  readonly capabilities: readonly PluginCapability[];
  openSource(target: SourceTarget): Promise<void>;
}

export interface PluginWorkspaceHandle {
  dispose(): void;
}

export interface PluginWorkspaceModule {
  mount(container: HTMLElement, host: PluginWorkspaceHost): PluginWorkspaceHandle;
}
