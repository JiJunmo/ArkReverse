export type PackageFileKind = "directory" | "container" | "configuration" | "resource-index" | "native-library" | "abc" | "image" | "text" | "binary";
export interface PackageRootV1 { readonly rootId: string; readonly artifactId: string; readonly name: string; readonly size: number }
export interface PackageFileV1 {
  readonly fileId: string; readonly rootId: string; readonly containerId: string; readonly path: string;
  readonly name: string; readonly kind: PackageFileKind; readonly size: number | null; readonly compressedSize: number | null;
  readonly directory: boolean; readonly childContainerId: string | null; readonly crc32: string | null;
  readonly contentHash: string | null; readonly readable: boolean; readonly unavailableReason: string | null;
  readonly architecture: string | null;
}
export interface PackageEvidenceV1 { readonly fileId: string; readonly jsonPointer: string; readonly value: unknown }
export interface ComponentSourceTargetV1 {
  readonly status: "exact" | "candidate" | "unresolved";
  readonly candidates: readonly { readonly sourceUnitKey: string; readonly logicalPath: string }[];
  readonly reason: string;
}
export interface AppComponentV1 {
  readonly name: string; readonly type: string; readonly main: boolean; readonly exported: unknown;
  readonly srcEntry: string | null; readonly skills: unknown; readonly evidence: PackageEvidenceV1;
  readonly source: ComponentSourceTargetV1;
}
export interface ResourceQualifierV1 { readonly type: number; readonly value: number; readonly label: string }
export interface ResourceValueV1 {
  readonly qualifiers: readonly ResourceQualifierV1[]; readonly value: string | null;
  readonly rawOffset: number; readonly byteLength: number; readonly status: "decoded" | "unsupported";
}
export interface ResourceEntryV1 {
  readonly id: number; readonly hexId: string; readonly type: string; readonly typeCode: number; readonly name: string;
  readonly values: readonly ResourceValueV1[];
}
export interface ResourceIndexV1 {
  readonly format: "restool-v1" | "restool-v2" | "unknown"; readonly version: string;
  readonly status: "decoded" | "unsupported" | "invalid"; readonly entries: readonly ResourceEntryV1[];
  readonly diagnostics: readonly string[];
}
