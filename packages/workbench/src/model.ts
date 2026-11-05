import type { FunctionSummary, SourceFileSummary, SourceFunctionSummary } from "@arkreverse/source";
import type { SourceResultV1 } from "@arkreverse/protocol";

export type WorkbenchView = "source" | "runtime" | "bytecode" | "cfg" | "ir" | "details";

export interface CoverageSummary {
  readonly functions: number;
  readonly emittedFunctions: number;
  readonly unsupportedFunctions: number;
  readonly operations: number;
  readonly representedOperations: number;
}

export interface ProjectSummary {
  readonly recoveryEvidence?: ReturnType<import("@arkreverse/application").HeadlessProjectSession["recoveryEvidence"]>;
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly units: readonly UnitSummary[];
}

export interface UnitSummary {
  readonly sourceCoverage?: { readonly totalFunctions: number;
    readonly counts: Readonly<Record<string, number>> } | null;
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly syntaxStatus: string;
  readonly coverage: CoverageSummary;
  readonly availableViews: readonly WorkbenchView[];
}

export type { FunctionSummary } from "@arkreverse/source";

export interface FunctionPage {
  readonly total: number;
  readonly offset: number;
  readonly limit: number;
  readonly functions: readonly FunctionSummary[];
}

export interface WorkbenchFunctionLocation {
  readonly projectId: string;
  readonly unitId: string;
  readonly file: SourceFileSummary;
  readonly function: SourceFunctionSummary;
}

export interface GraphNode {
  readonly id: string;
  readonly label: string;
  readonly detail: string;
  readonly reachable: boolean;
}

export interface GraphEdge {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly kind: string;
  readonly label: string;
}

export interface GraphRegion {
  readonly id: string;
  readonly kind: "cyclic" | "irreducible" | "unreachable" | "sequence" | "chunk";
  readonly label: string;
  readonly detail: string;
  readonly nodeIds: readonly string[];
  readonly evidence: "strongly-connected-component" | "reachability" | "single-entry-chain" | "display-limit";
  readonly collapsedByDefault: boolean;
}

export interface FunctionView {
  readonly navigation?: Pick<SourceResultV1, "sourceId" | "symbols" | "functions" | "origins" | "classNames"> & {
    readonly sourceUnitKey: string; readonly mode: "readable-js" | "low-level-js"; readonly offset: number };
  readonly sourceId?: string;
  readonly sourceMode?: import("@arkreverse/protocol").SourceOutputMode;
  readonly quality?: import("@arkreverse/protocol").SourceCoverageV1;
  readonly diagnostics?: readonly import("@arkreverse/protocol").SourceDiagnosticV1[];
  readonly view: WorkbenchView;
  readonly language: string;
  readonly content: string;
  readonly filename: string;
  readonly mapping?: {
    /** Generated-source offsets are absolute within the production source file. */
    readonly source?: {
      readonly fileId: string;
      readonly contentOffset: number | null;
      readonly exact: boolean;
    };
    /** Character ranges of instruction lines in this rendered bytecode view. */
    readonly instructions?: readonly {
      readonly pc: string;
      readonly start: number;
      readonly end: number;
    }[];
  };
  readonly graph?: {
    readonly entryNodeId: string | null;
    readonly nodes: readonly GraphNode[];
    readonly edges: readonly GraphEdge[];
    readonly regions?: readonly GraphRegion[];
  };
}

export type { SourceClassSummary, SourceFileSummary, SourceFunctionSummary, SourceMemberKind,
  SourceProjectTree } from "./source-project.js";
