import { digestOf } from "./identity.js";

export const ENTRY_PERMISSION_STATES = ["declared", "defaulted", "unknown"] as const;
export type EntryPermissionState = (typeof ENTRY_PERMISSION_STATES)[number];

export const EFFECTIVE_EXPOSURES = ["public", "restricted", "internal", "unknown"] as const;
export type EffectiveExposure = (typeof EFFECTIVE_EXPOSURES)[number];

export const EXPORTED_STATES = ["declared", "defaulted", "unknown"] as const;
export type ExportedState = (typeof EXPORTED_STATES)[number];

export type EntryKind = "ability" | "extension" | "webview-bridge";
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

export interface EntrySkillUri {
  readonly scheme?: string;
  readonly host?: string;
  readonly port?: string;
  readonly path?: string;
  readonly pathStartWith?: string;
  readonly pathRegex?: string;
  readonly type?: string;
}

export interface EntrySkill {
  readonly actions: readonly string[];
  readonly entities: readonly string[];
  readonly uris: readonly EntrySkillUri[];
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
  readonly readPermission?: string | null;
  readonly writePermission?: string | null;
  readonly skills: readonly EntrySkill[];
  readonly attackVectors: readonly string[];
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
  const readPermission = normalizeSinglePermission(record["readPermission"]);
  const writePermission = normalizeSinglePermission(record["writePermission"]);
  const permissions = normalizePermissions(record["permissions"], readPermission, writePermission, input.policy, gaps);
  const skills = normalizeSkills(record["skills"]);

  let effectiveExposure: EffectiveExposure;
  if (exported.state === "unknown") effectiveExposure = "unknown";
  else if (exported.value === false) effectiveExposure = "internal";
  else if (permissions.state === "unknown") effectiveExposure = "unknown";
  else if (permissions.partiallyUnprotected) effectiveExposure = "public";
  else effectiveExposure = (permissions.value?.length ?? 0) === 0 ? "public" : "restricted";

  const attackVectors = deriveAttackVectors(input.kind, effectiveExposure, skills);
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
      ...(readPermission !== undefined ? { readPermission } : {}),
      ...(writePermission !== undefined ? { writePermission } : {}),
      skills,
      attackVectors,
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

function normalizeSinglePermission(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : undefined;
}

function normalizePermissions(
  raw: unknown,
  readPermission: string | undefined,
  writePermission: string | undefined,
  policy: EntryNormalizationPolicy,
  gaps: string[],
): {
  readonly value: readonly string[] | null;
  readonly state: EntryPermissionState;
  readonly basis: string | null;
  readonly partiallyUnprotected?: boolean;
} {
  if (raw === undefined || raw === null) {
    if (readPermission !== undefined || writePermission !== undefined) {
      const merged = [...new Set([readPermission, writePermission].filter((v): v is string => Boolean(v)))].sort();
      const bothDeclared = readPermission !== undefined && writePermission !== undefined;
      return {
        value: merged,
        state: "declared",
        basis: bothDeclared
          ? "Protected by declared readPermission and writePermission"
          : readPermission !== undefined
            ? "Declared readPermission only; writePermission is missing (write operations unguarded)"
            : "Declared writePermission only; readPermission is missing (read operations unguarded)",
        partiallyUnprotected: !bothDeclared,
      };
    }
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

function normalizeSkills(raw: unknown): readonly EntrySkill[] {
  if (!Array.isArray(raw)) return [];
  const out: EntrySkill[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const actions = Array.isArray(record["actions"])
      ? record["actions"].filter((v): v is string => typeof v === "string" && v.trim() !== "").map(v => v.trim())
      : [];
    const entities = Array.isArray(record["entities"])
      ? record["entities"].filter((v): v is string => typeof v === "string" && v.trim() !== "").map(v => v.trim())
      : [];
    const uris: EntrySkillUri[] = [];
    if (Array.isArray(record["uris"])) {
      for (const uriRaw of record["uris"]) {
        if (typeof uriRaw !== "object" || uriRaw === null || Array.isArray(uriRaw)) continue;
        const u = uriRaw as Record<string, unknown>;
        const clean = (k: string): string | undefined => typeof u[k] === "string" && u[k].trim() !== "" ? u[k].trim() : undefined;
        const entry: { -readonly [K in keyof EntrySkillUri]: EntrySkillUri[K] } = {};
        const scheme = clean("scheme"); if (scheme !== undefined) entry.scheme = scheme;
        const host = clean("host"); if (host !== undefined) entry.host = host;
        const port = clean("port"); if (port !== undefined) entry.port = port;
        const path = clean("path"); if (path !== undefined) entry.path = path;
        const pathStartWith = clean("pathStartWith"); if (pathStartWith !== undefined) entry.pathStartWith = pathStartWith;
        const pathRegex = clean("pathRegex"); if (pathRegex !== undefined) entry.pathRegex = pathRegex;
        const type = clean("type"); if (type !== undefined) entry.type = type;
        if (Object.keys(entry).length > 0) uris.push(entry);
      }
    }
    if (actions.length > 0 || entities.length > 0 || uris.length > 0) {
      out.push({ actions, entities, uris });
    }
  }
  return out;
}

function deriveAttackVectors(
  kind: EntryKind,
  exposure: EffectiveExposure,
  skills: readonly EntrySkill[],
): readonly string[] {
  if (exposure === "internal") return [];
  if (kind === "webview-bridge") {
    return ["untrusted-web-jsbridge", "cross-origin-sop-cors-bypass", "webview-message-port"];
  }
  const vectors = new Set<string>();
  vectors.add("malicious-app-want");
  if (kind === "extension") vectors.add("ipc-rpc-caller");
  const hasWebLink = skills.some(
    skill =>
      skill.uris.some(uri => uri.scheme !== undefined || uri.host !== undefined) ||
      skill.entities.some(entity => entity.includes("browsable")) ||
      skill.actions.some(action => action.includes("viewData")),
  );
  if (hasWebLink) vectors.add("malicious-webpage-deeplink");
  return [...vectors];
}
