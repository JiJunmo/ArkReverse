export interface ArkReverseDesktopBridge {
  readonly isDesktop: true;
  securityRequest(method: string, payload?: unknown): Promise<unknown>;
  mcpSetup(options?: { root?: string; permission?: string }): Promise<ReturnType<typeof import("../main/mcp-setup.js").buildMcpSetup>>;
  mcpSelfCheck(): Promise<{ result: unknown; stderr: string }>;
  getState(): Promise<{ readonly projectRoot: string | null; readonly serviceUrl: string | null;
    readonly platform: string }>;
  openProject(): Promise<string | null>;
  createProject(): Promise<string | null>;
  listProjects(): Promise<readonly import("../main/project-library.js").LibraryProjectStatus[]>;
  projectAction(input: { path: string; action: "open" | "reveal" | "measure" | "trash" | "forget" }): Promise<unknown>;
  closeProject(): Promise<void>;
  importApplication(): Promise<void>;
  chooseImport(): Promise<string | null>;
  chooseImportFiles(): Promise<readonly string[]>;
  chooseExportDirectory(): Promise<string | null>;
  deleteProject(projectId: string): Promise<{ readonly deleted: boolean;
    readonly scope: "analysis" | "workspace"; readonly name: string }>;
  takePendingImport(): Promise<string | readonly string[] | null>;
  showMenu(position?: { readonly x?: number; readonly y?: number }): Promise<void>;
  setTheme(theme: "light" | "dark"): Promise<void>;
  onImportReady(callback: () => void): () => void;
  onSourceCommand(callback: (command: string) => void): () => void;
}

declare global {
  interface Window { arkreverseDesktop?: ArkReverseDesktopBridge }
}
