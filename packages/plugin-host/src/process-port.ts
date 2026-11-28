export interface PluginExitInfo {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr?: string;
}

export interface PluginProcessHandle {
  readonly pid?: number;
  postMessage(message: unknown): void;
  onMessage(listener: (message: unknown) => void): () => void;
  onExit(listener: (info: PluginExitInfo) => void): () => void;
  getRecentStderr?(): string;
  kill(signal?: NodeJS.Signals): void;
}

export interface PluginProcessSpawnContext {
  readonly pluginId: string;
  readonly backendPath: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface ProcessFactory {
  spawn(context: PluginProcessSpawnContext): Promise<PluginProcessHandle>;
}
