export interface FunctionSummary {
  readonly id: string;
  readonly entityId: string | null;
  readonly displayName: string;
  readonly emittedName: string;
  readonly status: string;
  readonly reasons: readonly string[];
  readonly blocks: number | null;
  readonly operations: number | null;
  readonly instructions: number | null;
  readonly opaqueOperations: number | null;
  readonly sourceFileId?: string;
  readonly sourcePath?: string;
}
