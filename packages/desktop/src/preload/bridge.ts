export interface ArkReverseDesktopBridge {
  readonly isDesktop: true;
  getState(): Promise<{ readonly projectRoot: string | null; readonly serviceUrl: string | null;
    readonly platform: string }>;
  openProject(): Promise<string | null>;
  createProject(): Promise<string | null>;
  importApplication(): Promise<void>;
  chooseImport(): Promise<string | null>;
  chooseExportDirectory(): Promise<string | null>;
  takePendingImport(): Promise<string | null>;
  onImportReady(callback: () => void): () => void;
}

declare global {
  interface Window { arkreverseDesktop?: ArkReverseDesktopBridge }
}
