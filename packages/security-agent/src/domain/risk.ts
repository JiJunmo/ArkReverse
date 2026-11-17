import { digestOf } from "./identity.js";

export const RISK_OPERATION_KINDS = [
  "file-read",
  "file-write",
  "db-read",
  "db-write",
  "sensitive-data-read",
  "log-output",
  "network-output",
  "web-load",
  "web-bridge",
  "dynamic-load",
  "cross-component-call",
  "permission-sensitive",
  "other",
] as const;

export type RiskOperationKind = (typeof RISK_OPERATION_KINDS)[number];

export const RISK_DATA_ROLES = ["read", "write", "read-write", "unknown"] as const;
export type RiskDataRole = (typeof RISK_DATA_ROLES)[number];

export interface RiskLocation {
  readonly snapshotId: string;
  readonly artifactId: string;
  readonly functionEntityKey: string;
  readonly pc: number;
  readonly operationKind: RiskOperationKind;
  readonly dataRole: RiskDataRole;
}

export interface ConfigRiskLocation {
  readonly snapshotId: string;
  readonly configDigest: string;
  readonly jsonPointer: string;
  readonly operationKind: RiskOperationKind;
}

export function riskFingerprint(location: RiskLocation): string {
  return digestOf({
    kind: "risk-site:v1",
    snapshotId: location.snapshotId,
    artifactId: location.artifactId,
    functionEntityKey: location.functionEntityKey,
    pc: location.pc,
    operationKind: location.operationKind,
    dataRole: location.dataRole,
  });
}

export function configRiskFingerprint(location: ConfigRiskLocation): string {
  return digestOf({
    kind: "config-risk-site:v1",
    snapshotId: location.snapshotId,
    configDigest: location.configDigest,
    jsonPointer: location.jsonPointer,
    operationKind: location.operationKind,
  });
}

export function riskIdFor(fingerprint: string): string {
  return `risk:${fingerprint}`;
}
