import { createHash, type Hash } from "node:crypto";

const HASH_ALGORITHM = "sha256";
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const KEY_DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const MAX_IDENTITY_TEXT_BYTES = 1024 * 1024;

export const ANALYSIS_IDENTITY_VERSION = 1 as const;

export const EXECUTION_MODES = ["interactive", "batch-export", "debug"] as const;
export type ExecutionMode = (typeof EXECUTION_MODES)[number];

export const SOURCE_UNIT_KINDS = ["module", "record", "class", "function"] as const;
export type SourceUnitKind = (typeof SOURCE_UNIT_KINDS)[number];

export const SOURCE_OUTPUT_MODES = ["readable-js", "low-level-js"] as const;
export type SourceOutputMode = (typeof SOURCE_OUTPUT_MODES)[number];

export type Sha256Digest = `sha256:${string}`;
export type SourceUnitKey = `source-unit:v1:sha256:${string}`;
export type BaselineKey = `baseline:v1:sha256:${string}`;
export type CodeCacheKey = `code-cache:v1:sha256:${string}`;

export interface SourceUnitKeyInput {
  /** Content identity of the ABC file that owns the unit. */
  readonly artifactId: string;
  /** Granularity of the source unit. */
  readonly kind: SourceUnitKind;
  /** Fully qualified, original ABC entity locator; never a guessed display name. */
  readonly originalLocator: string;
}

export interface BaselineKeyInput {
  readonly artifactId: string;
  readonly profileBuildId: string;
  readonly parserBuildId: string;
  readonly catalogSchemaVersion: number;
  readonly indexSchemaVersion: number;
  readonly baselinePolicyVersion: number;
}

export interface CodeCacheKeyInput {
  readonly sourceUnitKey: string;
  readonly baselineKey: string;
  /** Hash of package-wide imports, exports, names and inheritance context. */
  readonly packageContextHash: string;
  readonly coreBuildId: string;
  readonly semanticsBuildId: string;
  readonly recoveryRulesBuildId: string;
  readonly passConfigHash: string;
  readonly printerBuildId: string;
  readonly sourceMode: SourceOutputMode;
}

export class ProtocolIdentityError extends Error {
  readonly code = "INVALID_ANALYSIS_IDENTITY" as const;

  constructor(message: string) {
    super(message);
    this.name = "ProtocolIdentityError";
  }
}

export function isExecutionMode(value: unknown): value is ExecutionMode {
  return typeof value === "string" && EXECUTION_MODES.includes(value as ExecutionMode);
}

export function assertExecutionMode(value: unknown): asserts value is ExecutionMode {
  if (!isExecutionMode(value)) {
    throw new ProtocolIdentityError(
      `execution mode must be one of: ${EXECUTION_MODES.join(", ")}`,
    );
  }
}

export function createSourceUnitKey(input: SourceUnitKeyInput): SourceUnitKey {
  assertSha256Digest(input.artifactId, "artifactId");
  assertMember(input.kind, SOURCE_UNIT_KINDS, "source unit kind");
  assertIdentityText(input.originalLocator, "originalLocator");

  return createKey("source-unit", [
    ["artifactId", input.artifactId],
    ["kind", input.kind],
    ["originalLocator", input.originalLocator],
  ]) as SourceUnitKey;
}

export function createBaselineKey(input: BaselineKeyInput): BaselineKey {
  assertSha256Digest(input.artifactId, "artifactId");
  assertIdentityText(input.profileBuildId, "profileBuildId");
  assertIdentityText(input.parserBuildId, "parserBuildId");
  assertPositiveInteger(input.catalogSchemaVersion, "catalogSchemaVersion");
  assertPositiveInteger(input.indexSchemaVersion, "indexSchemaVersion");
  assertPositiveInteger(input.baselinePolicyVersion, "baselinePolicyVersion");

  return createKey("baseline", [
    ["artifactId", input.artifactId],
    ["profileBuildId", input.profileBuildId],
    ["parserBuildId", input.parserBuildId],
    ["catalogSchemaVersion", String(input.catalogSchemaVersion)],
    ["indexSchemaVersion", String(input.indexSchemaVersion)],
    ["baselinePolicyVersion", String(input.baselinePolicyVersion)],
  ]) as BaselineKey;
}

export function createCodeCacheKey(input: CodeCacheKeyInput): CodeCacheKey {
  assertSourceUnitKey(input.sourceUnitKey);
  assertBaselineKey(input.baselineKey);
  assertSha256Digest(input.packageContextHash, "packageContextHash");
  assertIdentityText(input.coreBuildId, "coreBuildId");
  assertIdentityText(input.semanticsBuildId, "semanticsBuildId");
  assertIdentityText(input.recoveryRulesBuildId, "recoveryRulesBuildId");
  assertSha256Digest(input.passConfigHash, "passConfigHash");
  assertIdentityText(input.printerBuildId, "printerBuildId");
  assertMember(input.sourceMode, SOURCE_OUTPUT_MODES, "source output mode");

  return createKey("code-cache", [
    ["sourceUnitKey", input.sourceUnitKey],
    ["baselineKey", input.baselineKey],
    ["packageContextHash", input.packageContextHash],
    ["coreBuildId", input.coreBuildId],
    ["semanticsBuildId", input.semanticsBuildId],
    ["recoveryRulesBuildId", input.recoveryRulesBuildId],
    ["passConfigHash", input.passConfigHash],
    ["printerBuildId", input.printerBuildId],
    ["sourceMode", input.sourceMode],
  ]) as CodeCacheKey;
}

export function isSha256Digest(value: unknown): value is Sha256Digest {
  return typeof value === "string" && DIGEST_PATTERN.test(value);
}

export function isSourceUnitKey(value: unknown): value is SourceUnitKey {
  return isKey(value, "source-unit");
}

export function isBaselineKey(value: unknown): value is BaselineKey {
  return isKey(value, "baseline");
}

export function isCodeCacheKey(value: unknown): value is CodeCacheKey {
  return isKey(value, "code-cache");
}

export function assertSha256Digest(
  value: unknown,
  fieldName = "digest",
): asserts value is Sha256Digest {
  if (!isSha256Digest(value)) {
    throw new ProtocolIdentityError(`${fieldName} must be a lowercase sha256 digest`);
  }
}

export function assertSourceUnitKey(value: unknown): asserts value is SourceUnitKey {
  assertKey(value, "source-unit", "sourceUnitKey");
}

export function assertBaselineKey(value: unknown): asserts value is BaselineKey {
  assertKey(value, "baseline", "baselineKey");
}

export function assertCodeCacheKey(value: unknown): asserts value is CodeCacheKey {
  assertKey(value, "code-cache", "codeCacheKey");
}

function createKey(namespace: "source-unit" | "baseline" | "code-cache", fields: readonly (readonly [string, string])[]): string {
  const hash = createHash(HASH_ALGORITHM);
  writeFramedText(hash, "arkreverse-analysis-identity");
  writeFramedText(hash, namespace);
  writeFramedText(hash, `v${ANALYSIS_IDENTITY_VERSION}`);
  for (const [fieldName, value] of fields) {
    writeFramedText(hash, fieldName);
    writeFramedText(hash, value);
  }
  return `${namespace}:v${ANALYSIS_IDENTITY_VERSION}:sha256:${hash.digest("hex")}`;
}

/** Length-prefixed UTF-16LE preserves every JavaScript string without delimiter collisions. */
function writeFramedText(hash: Hash, value: string): void {
  const bytes = Buffer.from(value, "utf16le");
  if (bytes.byteLength > MAX_IDENTITY_TEXT_BYTES) {
    throw new ProtocolIdentityError(
      `identity component exceeds ${MAX_IDENTITY_TEXT_BYTES} bytes`,
    );
  }
  const length = Buffer.allocUnsafe(4);
  length.writeUInt32LE(bytes.byteLength, 0);
  hash.update(length);
  hash.update(bytes);
}

function isKey(value: unknown, namespace: "source-unit" | "baseline" | "code-cache"): boolean {
  if (typeof value !== "string") return false;
  const prefix = `${namespace}:v${ANALYSIS_IDENTITY_VERSION}:sha256:`;
  return value.startsWith(prefix) && KEY_DIGEST_PATTERN.test(value.slice(prefix.length));
}

function assertKey(
  value: unknown,
  namespace: "source-unit" | "baseline" | "code-cache",
  fieldName: string,
): void {
  if (!isKey(value, namespace)) {
    throw new ProtocolIdentityError(
      `${fieldName} must be a ${namespace}:v${ANALYSIS_IDENTITY_VERSION}:sha256 key`,
    );
  }
}

function assertIdentityText(value: unknown, fieldName: string): asserts value is string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ProtocolIdentityError(`${fieldName} must be a non-empty string`);
  }
  if (Buffer.byteLength(value, "utf16le") > MAX_IDENTITY_TEXT_BYTES) {
    throw new ProtocolIdentityError(
      `${fieldName} exceeds ${MAX_IDENTITY_TEXT_BYTES} UTF-16LE bytes`,
    );
  }
}

function assertPositiveInteger(value: unknown, fieldName: string): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new ProtocolIdentityError(`${fieldName} must be a positive safe integer`);
  }
}

function assertMember<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fieldName: string,
): asserts value is T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw new ProtocolIdentityError(`${fieldName} must be one of: ${allowed.join(", ")}`);
  }
}
