import { createHash } from "node:crypto";
import type { BytecodeCfgShardSetManifestV1 } from "./bytecode-cfg-shards.js";
import { canonicalJson } from "./raw-snapshot.js";
import type { RawShardSetManifestV1 } from "./raw-shards.js";

export interface ApplicationBytecodeCfgInput {
  readonly occurrencePath: string;
  readonly rawDirectory: string;
  readonly cfgDirectory: string;
  readonly raw: RawShardSetManifestV1;
  readonly cfg: BytecodeCfgShardSetManifestV1;
}

export interface ApplicationBytecodeCfgSnapshotV1 {
  readonly schemaVersion: 1;
  readonly kind: "application-bytecode-cfg-snapshot";
  readonly canonicalization: "canonical-json-v1";
  readonly snapshotId: string;
  readonly package: {
    readonly artifactId: string;
    readonly size: string;
    readonly kind: "hap" | "app" | "hsp" | "zip" | "directory";
  };
  readonly producer: { readonly builder: "application-bytecode-cfg-v1" };
  readonly status: { readonly execution: "completed"; readonly result: "complete" | "partial" | "failed" };
  readonly artifacts: readonly {
    readonly occurrencePath: string;
    readonly artifact: RawShardSetManifestV1["artifact"];
    readonly profileId: string;
    readonly rawSnapshotId: string;
    readonly rawStatus: RawShardSetManifestV1["status"];
    readonly cfgSnapshotId: string;
    readonly cfgStatus: BytecodeCfgShardSetManifestV1["status"];
    readonly storage: { readonly rawDirectory: string; readonly cfgDirectory: string };
    readonly coverage: BytecodeCfgShardSetManifestV1["coverage"];
  }[];
  readonly coverage: {
    readonly abcArtifacts: number;
    readonly enumeratedFunctions: number;
    readonly completeFunctions: number;
    readonly partialFunctions: number;
    readonly absentFunctions: number;
    readonly failedFunctions: number;
    readonly decodedInstructions: number;
    readonly assignedInstructions: number;
    readonly decodedCodeBytes: string;
    readonly totalCodeBytes: string;
    readonly blocks: number;
    readonly reachableBlocks: number;
    readonly unreachableBlocks: number;
    readonly normalEdges: number;
    readonly exceptionEdges: number;
    readonly functionsWithDiagnostics: number;
    readonly structurallyValid: boolean;
  };
}

export function assembleApplicationBytecodeCfgSnapshot(
  packageInfo: ApplicationBytecodeCfgSnapshotV1["package"],
  inputs: readonly ApplicationBytecodeCfgInput[],
): ApplicationBytecodeCfgSnapshotV1 {
  if (!/^sha256:[0-9a-f]{64}$/.test(packageInfo.artifactId) || !/^(0|[1-9][0-9]*)$/.test(packageInfo.size)) {
    throw new Error("Application package identity is invalid");
  }
  if (inputs.length === 0) throw new Error("Application CFG snapshot requires at least one ABC artifact");
  const paths = new Set<string>();
  const artifacts = inputs.map((input) => {
    if (input.occurrencePath.length === 0 || paths.has(input.occurrencePath)) {
      throw new Error(`Application ABC occurrence path is empty or duplicated: ${input.occurrencePath}`);
    }
    paths.add(input.occurrencePath);
    if (input.cfg.rawSnapshotId !== input.raw.snapshotId ||
        input.cfg.artifact.artifactId !== input.raw.artifact.artifactId) {
      throw new Error(`CFG snapshot for ${input.occurrencePath} is not derived from its Raw snapshot`);
    }
    return { occurrencePath: input.occurrencePath, artifact: input.raw.artifact,
      profileId: input.raw.producer.profileId, rawSnapshotId: input.raw.snapshotId,
      rawStatus: input.raw.status, cfgSnapshotId: input.cfg.snapshotId, cfgStatus: input.cfg.status,
      storage: { rawDirectory: input.rawDirectory, cfgDirectory: input.cfgDirectory },
      coverage: input.cfg.coverage };
  }).sort((left, right) => left.occurrencePath.localeCompare(right.occurrencePath));

  const coverage = {
    abcArtifacts: artifacts.length,
    enumeratedFunctions: sum(artifacts, "enumeratedFunctions"),
    completeFunctions: sum(artifacts, "completeFunctions"),
    partialFunctions: sum(artifacts, "partialFunctions"),
    absentFunctions: sum(artifacts, "absentFunctions"),
    failedFunctions: sum(artifacts, "failedFunctions"),
    decodedInstructions: sum(artifacts, "decodedInstructions"),
    assignedInstructions: sum(artifacts, "assignedInstructions"),
    decodedCodeBytes: sumDecimal(artifacts, "decodedCodeBytes"),
    totalCodeBytes: sumDecimal(artifacts, "totalCodeBytes"),
    blocks: sum(artifacts, "blocks"),
    reachableBlocks: sum(artifacts, "reachableBlocks"),
    unreachableBlocks: sum(artifacts, "unreachableBlocks"),
    normalEdges: sum(artifacts, "normalEdges"),
    exceptionEdges: sum(artifacts, "exceptionEdges"),
    functionsWithDiagnostics: sum(artifacts, "functionsWithDiagnostics"),
    structurallyValid: artifacts.every((item) => item.coverage.structurallyValid),
  };
  const result = artifacts.every((item) => item.cfgStatus.result === "failed") ? "failed" as const
    : artifacts.every((item) => item.cfgStatus.result === "complete") && coverage.structurallyValid &&
      coverage.failedFunctions === 0 && coverage.partialFunctions === 0 &&
      coverage.decodedInstructions === coverage.assignedInstructions ? "complete" as const : "partial" as const;
  const unsigned = { schemaVersion: 1 as const, kind: "application-bytecode-cfg-snapshot" as const,
    canonicalization: "canonical-json-v1" as const, package: packageInfo,
    producer: { builder: "application-bytecode-cfg-v1" as const },
    status: { execution: "completed" as const, result }, artifacts, coverage };
  const snapshot: ApplicationBytecodeCfgSnapshotV1 = { ...unsigned, snapshotId: hashCanonical(unsigned) };
  const errors = validateApplicationBytecodeCfgSnapshot(snapshot);
  if (errors.length > 0) throw new Error(`Application CFG snapshot is invalid: ${errors.join("; ")}`);
  return snapshot;
}

export function validateApplicationBytecodeCfgSnapshot(
  snapshot: ApplicationBytecodeCfgSnapshotV1,
): readonly string[] {
  const errors: string[] = [];
  if (snapshot.schemaVersion !== 1 || snapshot.kind !== "application-bytecode-cfg-snapshot" ||
      snapshot.canonicalization !== "canonical-json-v1") errors.push("application CFG envelope is invalid");
  const { snapshotId: _snapshotId, ...unsigned } = snapshot;
  if (snapshot.snapshotId !== hashCanonical(unsigned)) errors.push("application CFG snapshotId differs");
  if (new Set(snapshot.artifacts.map((item) => item.occurrencePath)).size !== snapshot.artifacts.length) {
    errors.push("application ABC occurrence paths are not unique");
  }
  if (snapshot.coverage.abcArtifacts !== snapshot.artifacts.length ||
      snapshot.coverage.enumeratedFunctions !== sum(snapshot.artifacts, "enumeratedFunctions") ||
      snapshot.coverage.completeFunctions !== sum(snapshot.artifacts, "completeFunctions") ||
      snapshot.coverage.partialFunctions !== sum(snapshot.artifacts, "partialFunctions") ||
      snapshot.coverage.absentFunctions !== sum(snapshot.artifacts, "absentFunctions") ||
      snapshot.coverage.failedFunctions !== sum(snapshot.artifacts, "failedFunctions") ||
      snapshot.coverage.decodedInstructions !== sum(snapshot.artifacts, "decodedInstructions") ||
      snapshot.coverage.assignedInstructions !== sum(snapshot.artifacts, "assignedInstructions") ||
      snapshot.coverage.decodedCodeBytes !== sumDecimal(snapshot.artifacts, "decodedCodeBytes") ||
      snapshot.coverage.totalCodeBytes !== sumDecimal(snapshot.artifacts, "totalCodeBytes") ||
      snapshot.coverage.blocks !== sum(snapshot.artifacts, "blocks") ||
      snapshot.coverage.reachableBlocks !== sum(snapshot.artifacts, "reachableBlocks") ||
      snapshot.coverage.unreachableBlocks !== sum(snapshot.artifacts, "unreachableBlocks") ||
      snapshot.coverage.normalEdges !== sum(snapshot.artifacts, "normalEdges") ||
      snapshot.coverage.exceptionEdges !== sum(snapshot.artifacts, "exceptionEdges") ||
      snapshot.coverage.functionsWithDiagnostics !== sum(snapshot.artifacts, "functionsWithDiagnostics")) {
    errors.push("application CFG aggregate coverage differs");
  }
  return errors;
}

type Artifact = ApplicationBytecodeCfgSnapshotV1["artifacts"][number];
type NumericCoverageKey = "enumeratedFunctions" | "completeFunctions" | "partialFunctions" |
  "absentFunctions" | "failedFunctions" | "decodedInstructions" | "assignedInstructions" | "blocks" |
  "reachableBlocks" | "unreachableBlocks" | "normalEdges" | "exceptionEdges" | "functionsWithDiagnostics";
function sum(artifacts: readonly Artifact[], key: NumericCoverageKey): number {
  return artifacts.reduce((total, item) => total + item.coverage[key], 0);
}

function sumDecimal(artifacts: readonly Artifact[], key: "decodedCodeBytes" | "totalCodeBytes"): string {
  return artifacts.reduce((total, item) => total + BigInt(item.coverage[key]), 0n).toString();
}

function hashCanonical(value: unknown): string {
  return `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
}
