export type PackageKind = "hap" | "app" | "hsp" | "zip" | "directory";

export type ArtifactKind =
  | "abc"
  | "configuration"
  | "native-library"
  | "resource"
  | "signature"
  | "nested-package"
  | "other";

export interface ArtifactInfo {
  readonly path: string;
  readonly containerPath: string;
  readonly containerChain: readonly string[];
  readonly entryPath: string;
  readonly kind: ArtifactKind;
  readonly size: number;
  readonly compressedSize?: number;
  readonly sha256?: string;
}

export interface ModuleInfo {
  readonly containerPath: string;
  readonly name?: string;
  readonly type?: string;
  readonly configurationPath: string;
  readonly configurationFormat: "json" | "json5" | "legacy-json";
}

export interface Diagnostic {
  readonly code: string;
  readonly severity: "warning" | "error";
  readonly path?: string;
  readonly message: string;
}

export interface PackageInfo {
  readonly sourcePath: string;
  readonly kind: PackageKind;
  readonly size: number;
  readonly sha256?: string;
  readonly entryCount: number;
  readonly totalUncompressedSize: number;
  readonly modules: readonly ModuleInfo[];
  readonly artifacts: readonly ArtifactInfo[];
  readonly diagnostics: readonly Diagnostic[];
}

export interface AnalysisSession {
  readonly schemaVersion: 1;
  readonly createdAt: string;
  readonly package: PackageInfo;
}
