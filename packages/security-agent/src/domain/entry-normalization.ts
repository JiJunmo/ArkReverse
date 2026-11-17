import { digestOf } from "./identity.js";

export const ENTRY_PERMISSION_STATES = ["declared", "defaulted", "unknown"] as const;
export type EntryPermissionState = (typeof ENTRY_PERMISSION_STATES)[number];

export const EFFECTIVE_EXPOSURES = ["public", "restricted", "internal", "unknown"] as const;
export type EffectiveExposure = (typeof EFFECTIVE_EXPOSURES)[number];

export const EXPORTED_STATES = ["declared", "defaulted", "unknown"] as const;
export type ExportedState = (typeof EXPORTED_STATES)[number];

export type EntryKind = "ability" | "extension";
export type EntryConfigSource = "parsed" | "json5-raw";

export interface PolicyDefault<T> {
  readonly value: T;
  readonly basis: string;
}

export interface EntryNormalizationPolicy {
  readonly id: string;
  readonly version: number;
  readonly hash: string;
  readonly platform: string;
  readonly apiVersion: string;
  readonly configModel: "stage";
  readonly exportedDefault: PolicyDefault<boolean> | null;
  readonly permissionsDefault: PolicyDefault<readonly string[]> | null;
}

export type EntryNormalizationPolicyInput = Omit<EntryNormalizationPolicy, "hash" | "configModel"> & {
  readonly configModel?: "stage";
};

export function createEntryNormalizationPolicy(input: EntryNormalizationPolicyInput): EntryNormalizationPolicy {
  const policy: EntryNormalizationPolicy = {
    id: input.id,
    version: input.version,
    platform: input.platform,
    apiVersion: input.apiVersion,
    configModel: input.configModel ?? "stage",
    exportedDefault: input.exportedDefault,
    permissionsDefault: input.permissionsDefault,
    hash: "",
  };
  return {
    ...policy,
    hash: digestOf({
      kind: "entry-normalization-policy:v1",
      id: policy.id,
      version: policy.version,
      platform: policy.platform,
      apiVersion: policy.apiVersion,
      configModel: policy.configModel,
      exportedDefault: policy.exportedDefault,
      permissionsDefault: policy.permissionsDefault,
    }),
  };
}

export interface NormalizeComponentInput {
  readonly snapshotId: string;
  readonly kind: EntryKind;
  readonly extensionType?: string;
  readonly raw: unknown;
  readonly source: EntryConfigSource;
  readonly jsonPointer: string;
  readonly contentDigest: string;
  readonly scopeComplete: boolean;
  readonly priorGaps?: readonly string[];
  readonly policy: EntryNormalizationPolicy;
}

export interface NormalizedEntry {
  readonly componentId: string;
  readonly snapshotId: string;
  readonly kind: EntryKind;
  readonly extensionType?: string;
  readonly name: string;
  readonly srcEntry: string | null;
  readonly declaredExported: boolean | null;
  readonly exportedState: ExportedState;
  readonly exportedBasis: string | null;
  readonly effectiveExposure: EffectiveExposure;
  readonly permissions: readonly string[] | null;
  readonly permissionState: EntryPermissionState;
  readonly permissionsBasis: string | null;
  readonly scopeComplete: boolean;
  readonly coverageGaps: readonly string[];
  readonly policyId: string;
  readonly policyVersion: number;
  readonly policyHash: string;
  readonly platform: string;
  readonly apiVersion: string;
  readonly configModel: "stage";
  readonly configDigest: string;
  readonly jsonPointer: string;
}

export interface NormalizeComponentResult {
  readonly entry: NormalizedEntry | null;
  readonly gaps: readonly string[];
  readonly scopeComplete: boolean;
}

export function normalizeComponentEntry(input: NormalizeComponentInput): NormalizeComponentResult {
  const priorGaps = [...(input.priorGaps ?? [])];
  if (input.source === "json5-raw") {
    return {
      entry: null,
      gaps: [...priorGaps, "config-raw-only"],
      scopeComplete: false,
    };
  }
  if (typeof input.raw !== "object" || input.raw === null || Array.isArray(input.raw)) {
    return {
      entry: null,
      gaps: [...priorGaps, "component-object-invalid"],
      scopeComplete: false,
    };
  }
  const record = input.raw as Record<string, unknown>;
  const gaps: string[] = [...priorGaps];

  const name = typeof record["name"] === "string" ? record["name"].trim() : "";
  if (name === "") {
    return {
      entry: null,
      gaps: [...gaps, typeof record["name"] === "string" ? "component-name-empty" : "component-name-missing"],
      scopeComplete: false,
    };
  }

  const srcEntryRaw = record["srcEntry"];
  let srcEntry: string | null = null;
  if (typeof srcEntryRaw === "string" && srcEntryRaw.trim() !== "") srcEntry = srcEntryRaw.trim();
  else gaps.push(typeof srcEntryRaw === "string" ? "src-entry-empty" : "src-entry-missing");

  const exported = normalizeExported(record["exported"], input.policy, gaps);
  const permissions = normalizePermissions(record["permissions"], input.policy, gaps);

  let effectiveExposure: EffectiveExposure;
  if (exported.state === "unknown") effectiveExposure = "unknown";
  else if (exported.value === false) effectiveExposure = "internal";
  else if (permissions.state === "unknown") effectiveExposure = "unknown";
  else effectiveExposure = (permissions.value?.length ?? 0) === 0 ? "public" : "restricted";

  const scopeComplete = input.scopeComplete;
  const componentId = `component:${digestOf({
    kind: input.kind,
    extensionType: input.extensionType ?? null,
    snapshotId: input.snapshotId,
    name,
    srcEntry,
    jsonPointer: input.jsonPointer,
    configDigest: input.contentDigest,
  })}`;

  return {
    entry: {
      componentId,
      snapshotId: input.snapshotId,
      kind: input.kind,
      ...(input.extensionType === undefined ? {} : { extensionType: input.extensionType }),
      name,
      srcEntry,
      declaredExported: exported.value,
      exportedState: exported.state,
      exportedBasis: exported.basis,
      effectiveExposure,
      permissions: permissions.value,
      permissionState: permissions.state,
      permissionsBasis: permissions.basis,
      scopeComplete,
      coverageGaps: gaps,
      policyId: input.policy.id,
      policyVersion: input.policy.version,
      policyHash: input.policy.hash,
      platform: input.policy.platform,
      apiVersion: input.policy.apiVersion,
      configModel: input.policy.configModel,
      configDigest: input.contentDigest,
      jsonPointer: input.jsonPointer,
    },
    gaps,
    scopeComplete,
  };
}

function normalizeExported(
  raw: unknown,
  policy: EntryNormalizationPolicy,
  gaps: string[],
): { readonly value: boolean | null; readonly state: ExportedState; readonly basis: string | null } {
  if (typeof raw === "boolean") return { value: raw, state: "declared", basis: null };
  if (raw === undefined || raw === null) {
    if (policy.exportedDefault !== null) {
      return { value: policy.exportedDefault.value, state: "defaulted", basis: policy.exportedDefault.basis };
    }
    gaps.push("exported-missing");
    return { value: null, state: "unknown", basis: null };
  }
  gaps.push("exported-invalid");
  return { value: null, state: "unknown", basis: null };
}

function normalizePermissions(
  raw: unknown,
  policy: EntryNormalizationPolicy,
  gaps: string[],
): { readonly value: readonly string[] | null; readonly state: EntryPermissionState; readonly basis: string | null } {
  if (raw === undefined || raw === null) {
    if (policy.permissionsDefault !== null) {
      return {
        value: [...policy.permissionsDefault.value].sort(),
        state: "defaulted",
        basis: policy.permissionsDefault.basis,
      };
    }
    gaps.push("permissions-missing");
    return { value: null, state: "unknown", basis: null };
  }
  if (!Array.isArray(raw) || raw.some(entry => typeof entry !== "string" || entry.trim() === "")) {
    gaps.push("permissions-invalid");
    return { value: null, state: "unknown", basis: null };
  }
  return {
    value: [...new Set(raw.map(entry => (entry as string).trim()))].sort(),
    state: "declared",
    basis: null,
  };
}
