import { createHash } from "node:crypto";
import { open, readFile, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createEntityKey, RawFunctionShardReader, type StableEntityKind } from "@arkreverse/abckit";
import { IndexService, type EntityIdentityRecord, type EntityIndexRecord, type ReferenceIndexRecord,
  type ReferenceRelation, type StringIndexRecord } from "@arkreverse/index";
import { streamTopLevelArray } from "./json-stream.js";

export interface RawIndexProgress {
  readonly stage: "classes" | "strings" | "literal-entities" | "functions" | "literal-references" | "function-references" | "diagnostics";
  readonly completed: number;
  readonly total: number | null;
}

export interface RawIndexSummary {
  readonly snapshotId: string;
  readonly artifactId: string;
  readonly classes: number;
  readonly fields: number;
  readonly functions: number;
  readonly strings: number;
  readonly literalArrays: number;
  readonly references: number;
  readonly diagnostics: number;
}

export interface RawIndexOptions {
  readonly resume?: boolean;
}

export async function indexRawShardSet(
  index: IndexService,
  manifestPath: string,
  onProgress?: (progress: RawIndexProgress) => void,
  options: RawIndexOptions = {},
): Promise<RawIndexSummary> {
  const manifestFile = resolve(manifestPath);
  const root = dirname(manifestFile);
  const top = await readRawManifestMetadata(manifestFile);
  const artifact = object(top.artifact, "artifact");
  const producer = object(top.producer, "producer");
  const storage = object(top.storage, "storage");
  const status = object(top.status, "status");
  const coverage = object(top.coverage, "coverage");
  const snapshotId = text(top.snapshotId, "snapshotId");
  const artifactId = text(artifact.artifactId, "artifact.artifactId");
  const artifactSize = safeNumber(text(artifact.size, "artifact.size"), "artifact.size");
  const version = numberArray(artifact.abcVersion, "artifact.abcVersion");
  const formatNamespace = `panda-abc:dynamic:${version.join(".")}`;
  if (status.execution !== "completed") throw new Error("Only completed Raw shard sets can be indexed");
  const nativeManifest = contained(root, text(storage.nativeManifest, "storage.nativeManifest"));
  const stringsDescriptor = object(storage.strings, "storage.strings");
  const literalsDescriptor = object(storage.literalArrays, "storage.literalArrays");
  const stringsPath = contained(root, text(stringsDescriptor.path, "storage.strings.path"));
  const literalsPath = contained(root, text(literalsDescriptor.path, "storage.literalArrays.path"));
  const totalFunctions = integer(coverage.enumeratedFunctions, "coverage.enumeratedFunctions");
  const totalClasses = integer(coverage.enumeratedClasses, "coverage.enumeratedClasses");
  const totalFields = integer(coverage.enumeratedFields, "coverage.enumeratedFields");
  const totalStrings = integer(stringsDescriptor.entries, "storage.strings.entries");
  const totalLiterals = integer(literalsDescriptor.entries, "storage.literalArrays.entries");

  index.upsertArtifact({ artifactId, objectHash: artifactId, byteSize: artifactSize,
    mediaKind: "application/vnd.ark.abc" });
  const existingStatus = index.rawSnapshotStatus(snapshotId);
  const canResume = options.resume === true && (existingStatus === "indexing" || existingStatus === "failed");
  if (existingStatus === "complete" && options.resume === true) {
    return { snapshotId, artifactId, classes: totalClasses, fields: totalFields, functions: totalFunctions,
      strings: totalStrings, literalArrays: totalLiterals, references: index.revisionReferenceCount(snapshotId),
      diagnostics: index.revisionDiagnosticCount(snapshotId) };
  }
  if (canResume) index.resumeRawSnapshot(snapshotId);
  else index.resetRawSnapshot({ snapshotId, artifactId,
    parserBuildId: text(producer.parserBuildId, "producer.parserBuildId"),
    profileId: text(producer.profileId, "producer.profileId"), schemaVersion: 1, manifestObject: snapshotId,
    status: "indexing" });

  const context: KeyContext = { artifactId, formatNamespace, snapshotId };
  try {
    await indexClasses(index, context, nativeManifest, totalClasses, onProgress);
    await indexStrings(index, context, stringsPath, totalStrings, onProgress);
    await indexLiteralEntities(index, context, literalsPath, totalLiterals, onProgress);
    await indexFunctionEntities(index, context, manifestFile, totalFunctions, onProgress);
    await indexLiteralReferences(index, context, literalsPath, totalLiterals, onProgress);
    await indexFunctionReferences(index, context, root, manifestFile, totalFunctions, onProgress);
    await indexDiagnostics(index, context, manifestFile, onProgress);
    index.completeRawSnapshot(snapshotId);
    return { snapshotId, artifactId, classes: totalClasses, fields: totalFields, functions: totalFunctions,
      strings: totalStrings, literalArrays: totalLiterals, references: index.revisionReferenceCount(snapshotId),
      diagnostics: index.revisionDiagnosticCount(snapshotId) };
  } catch (error) {
    index.failRawSnapshot(snapshotId);
    throw error;
  }
}

async function indexClasses(index: IndexService, context: KeyContext, nativeManifest: string, total: number,
                            onProgress?: (progress: RawIndexProgress) => void): Promise<void> {
  const stage = "classes";
  const resumeAt = index.indexProgress(context.snapshotId, stage);
  if (resumeAt >= total) { progress(onProgress, stage, total, total, true); return; }
  let seen = 0; let entities: EntityIndexRecord[] = [];
  for await (const value of streamTopLevelArray(nativeManifest, "classes")) {
    seen += 1;
    if (seen <= resumeAt) continue;
    const item = object(value, "native class");
    const classId = text(item.entityId, "class.entityId");
    const classKey = key(context, "class", classId);
    entities.push(entity(context, classKey, "class", classId, null, nullableText(item.name), null,
      null, false, "decoded"));
    for (const rawField of array(item.fields, "class.fields")) {
      const field = object(rawField, "field");
      const fieldId = text(field.entityId, "field.entityId");
      entities.push(entity(context, key(context, "field", fieldId), "field", fieldId, classKey,
        nullableText(field.name), null, null, false, "decoded"));
    }
    if (entities.length >= 500) {
      index.upsertEntities(entities); entities = []; index.setIndexProgress(context.snapshotId, stage, seen);
    }
    progress(onProgress, stage, seen, total);
  }
  index.upsertEntities(entities); index.setIndexProgress(context.snapshotId, stage, seen);
  progress(onProgress, stage, seen, total, true);
}

async function indexStrings(index: IndexService, context: KeyContext, stringsPath: string, total: number,
                            onProgress?: (progress: RawIndexProgress) => void): Promise<void> {
  const stage = "strings";
  const resumeAt = index.indexProgress(context.snapshotId, stage);
  if (resumeAt >= total) { progress(onProgress, stage, total, total, true); return; }
  let seen = 0; let strings: StringIndexRecord[] = [];
  for await (const value of streamTopLevelArray(stringsPath)) {
    seen += 1;
    if (seen <= resumeAt) continue;
    const item = object(value, "string");
    const entityId = text(item.entityId, "string.entityId");
    strings.push({ snapshotId: context.snapshotId, artifactId: context.artifactId, originalEntityId: entityId,
      stringKey: key(context, "string", entityId), displayText: typeof item.displayText === "string" ? item.displayText : "",
      decodeStatus: decodeStatus(item.decodeStatus) });
    if (strings.length >= 500) {
      index.upsertStrings(strings); strings = []; index.setIndexProgress(context.snapshotId, stage, seen);
    }
    progress(onProgress, stage, seen, total);
  }
  index.upsertStrings(strings); index.setIndexProgress(context.snapshotId, stage, seen);
  progress(onProgress, stage, seen, total, true);
}

async function indexLiteralEntities(index: IndexService, context: KeyContext, literalsPath: string, total: number,
                                    onProgress?: (progress: RawIndexProgress) => void): Promise<void> {
  const stage = "literal-entities";
  const resumeAt = index.indexProgress(context.snapshotId, stage);
  if (resumeAt >= total) { progress(onProgress, stage, total, total, true); return; }
  let seen = 0; let literals: EntityIndexRecord[] = [];
  for await (const value of streamTopLevelArray(literalsPath)) {
    seen += 1;
    if (seen <= resumeAt) continue;
    const item = object(value, "literal array");
    const entityId = text(item.entityId, "literalArray.entityId");
    literals.push(entity(context, key(context, "literal-array", entityId), "literal-array", entityId,
      null, `literal-array@${entityId}`, null, null, false, rawStatus(item.status)));
    if (literals.length >= 500) {
      index.upsertEntities(literals); literals = []; index.setIndexProgress(context.snapshotId, stage, seen);
    }
    progress(onProgress, stage, seen, total);
  }
  index.upsertEntities(literals); index.setIndexProgress(context.snapshotId, stage, seen);
  progress(onProgress, stage, seen, total, true);
}

async function indexFunctionEntities(index: IndexService, context: KeyContext, manifestFile: string, total: number,
                                     onProgress?: (progress: RawIndexProgress) => void): Promise<void> {
  const stage = "functions";
  const resumeAt = index.indexProgress(context.snapshotId, stage);
  if (resumeAt >= total) { progress(onProgress, stage, total, total, true); return; }
  let seen = 0; let functions: EntityIndexRecord[] = [];
  for await (const value of streamTopLevelArray(manifestFile, "functions")) {
    seen += 1;
    if (seen <= resumeAt) continue;
    const item = object(value, "function descriptor");
    const entityId = text(item.entityId, "function.entityId");
    const classId = text(item.classEntityId, "function.classEntityId");
    const functionKey = text(item.entityKey, "function.entityKey");
    functions.push(entity(context, functionKey, "function", entityId, key(context, "class", classId),
      nullableText(item.name), null, nullableSafeNumber(item.totalCodeBytes), Boolean(item.hasBody),
      item.decodeStatus === "partial" ? "partial" : "decoded"));
    if (functions.length >= 500) {
      index.upsertEntities(functions); functions = []; index.setIndexProgress(context.snapshotId, stage, seen);
    }
    progress(onProgress, stage, seen, total);
  }
  index.upsertEntities(functions); index.setIndexProgress(context.snapshotId, stage, seen);
  progress(onProgress, stage, seen, total, true);
}

async function indexLiteralReferences(index: IndexService, context: KeyContext, literalsPath: string, total: number,
                                      onProgress?: (progress: RawIndexProgress) => void): Promise<void> {
  const stage = "literal-references";
  const resumeAt = index.indexProgress(context.snapshotId, stage);
  if (resumeAt >= total) { progress(onProgress, stage, total, total, true); return; }
  let seen = 0; let sinceFlush = 0; let references: ReferenceIndexRecord[] = [];
  for await (const value of streamTopLevelArray(literalsPath)) {
    seen += 1;
    if (seen <= resumeAt) continue;
    const item = object(value, "literal array");
    const sourceId = text(item.entityId, "literalArray.entityId");
    const sourceKey = key(context, "literal-array", sourceId);
    for (const rawValue of array(item.values, "literalArray.values")) {
      const literalValue = object(rawValue, "literal value");
      const reference = nullableObject(literalValue.reference);
      if (reference !== null) references.push(referenceRecord(context, sourceKey,
        `literal:${sourceId}:${String(literalValue.index)}`, reference, null,
        { kind: "raw-literal-reference", index: literalValue.index }));
    }
    sinceFlush += 1;
    if (sinceFlush >= 512) {
      insertReferencesWithPlaceholders(index, context, references); references = []; sinceFlush = 0;
      index.setIndexProgress(context.snapshotId, stage, seen);
    }
    progress(onProgress, stage, seen, total);
  }
  insertReferencesWithPlaceholders(index, context, references);
  index.setIndexProgress(context.snapshotId, stage, seen);
  progress(onProgress, stage, seen, total, true);
}

async function indexFunctionReferences(index: IndexService, context: KeyContext, root: string,
                                       manifestFile: string, total: number,
                                       onProgress?: (progress: RawIndexProgress) => void): Promise<void> {
  const stage = "function-references";
  const resumeAt = index.indexProgress(context.snapshotId, stage);
  if (resumeAt >= total) { progress(onProgress, stage, total, total, true); return; }
  let seen = 0; let descriptors: Record<string, unknown>[] = [];
  const reader = new RawFunctionShardReader(root);
  try {
    for await (const value of streamTopLevelArray(manifestFile, "functions")) {
      seen += 1;
      if (seen <= resumeAt) continue;
      descriptors.push(object(value, "function descriptor"));
      if (descriptors.length >= 256) {
        const batch = await readFunctionBatch(context, reader, descriptors);
        insertReferencesWithPlaceholders(index, context, batch.references);
        index.updateEntitySources(batch.sourceUpdates);
        descriptors = [];
        index.setIndexProgress(context.snapshotId, stage, seen);
        progress(onProgress, stage, seen, total, true);
      }
    }
    if (descriptors.length > 0) {
      const batch = await readFunctionBatch(context, reader, descriptors);
      insertReferencesWithPlaceholders(index, context, batch.references);
      index.updateEntitySources(batch.sourceUpdates);
    }
  } finally {
    await reader.close();
  }
  index.setIndexProgress(context.snapshotId, stage, seen);
  progress(onProgress, stage, seen, total, true);
}

async function indexDiagnostics(index: IndexService, context: KeyContext, manifestFile: string,
                                onProgress?: (progress: RawIndexProgress) => void): Promise<void> {
  const stage = "diagnostics";
  let seen = 0;
  for await (const value of streamTopLevelArray(manifestFile, "diagnostics")) {
    const diagnostic = object(value, "diagnostic");
    const diagnosticId = digest([context.snapshotId, String(seen), JSON.stringify(diagnostic)]);
    index.addDiagnostic({ diagnosticId, revisionKey: context.snapshotId, artifactId: context.artifactId,
      stage: "decode", severity: "warning", code: typeof diagnostic.code === "string" ? diagnostic.code : "RAW_DIAGNOSTIC",
      detail: diagnostic });
    seen += 1;
    progress(onProgress, stage, seen, null, true);
  }
  index.setIndexProgress(context.snapshotId, stage, seen);
}

async function readFunctionBatch(context: KeyContext, reader: RawFunctionShardReader,
                                 descriptors: readonly Record<string, unknown>[]): Promise<{
  readonly references: readonly ReferenceIndexRecord[];
  readonly sourceUpdates: readonly { readonly snapshotId: string; readonly entityKey: string;
    readonly sourcePath: string | null }[];
}> {
  const results = await mapConcurrent(descriptors, 32, async (descriptor) => {
    const functionKey = text(descriptor.entityKey, "function.entityKey");
    const offset = descriptor.offset === undefined ? undefined : text(descriptor.offset, "function.offset");
    const bytes = await reader.read({ path: text(descriptor.path, "function.path"),
      byteSize: text(descriptor.byteSize, "function.byteSize"), ...(offset === undefined ? {} : { offset }) });
    const method = object(JSON.parse(bytes.toString("utf8")), "function shard");
    const debug = nullableObject(method.debug);
    const sourcePath = debug === null ? null : nullableObject(debug.sourceFile)?.displayText;
    const references: ReferenceIndexRecord[] = [];
    const code = nullableObject(method.code);
    const decode = code === null ? null : nullableObject(code.decode);
    for (const rawInstruction of decode === null ? [] : array(decode.instructions, "code.decode.instructions")) {
      const instruction = object(rawInstruction, "instruction");
      const opcode = object(instruction.opcode, "instruction.opcode");
      const mnemonic = text(opcode.name, "instruction.opcode.name");
      const pc = text(instruction.pc, "instruction.pc");
      let operandIndex = 0;
      for (const rawOperand of array(instruction.operands, "instruction.operands")) {
        const operand = object(rawOperand, "operand");
        const reference = nullableObject(operand.reference);
        if (reference !== null) references.push(referenceRecord(context, functionKey,
          `${functionKey}@pc:${pc}:operand:${operandIndex}`, reference, pc,
          { kind: "raw-instruction-operand", mnemonic, operandIndex }));
        operandIndex += 1;
      }
    }
    return { functionKey, sourcePath: typeof sourcePath === "string" ? sourcePath : null, references };
  });
  return { references: results.flatMap((item) => item.references),
    sourceUpdates: results.map((item) => ({ snapshotId: context.snapshotId,
      entityKey: item.functionKey, sourcePath: item.sourcePath })) };
}

function insertReferencesWithPlaceholders(index: IndexService, context: KeyContext,
                                          references: readonly ReferenceIndexRecord[]): void {
  const placeholders = new Map<string, EntityIdentityRecord>();
  for (const reference of references) {
    const target = reference.targetKey;
    const evidence = reference.evidence;
    if (target === null || typeof evidence.targetKind !== "string" || typeof evidence.targetEntityId !== "string") continue;
    const kind = stableKind(evidence.targetKind);
    if (kind === "module" || kind === "module-record") placeholders.set(target, { entityKey: target, artifactId: context.artifactId,
      kind, originalEntityId: evidence.targetEntityId });
  }
  index.ensureEntities([...placeholders.values()]);
  index.upsertReferences(references);
}

function referenceRecord(context: KeyContext, sourceKey: string, siteId: string,
                         reference: Record<string, unknown>, pc: string | null,
                         evidence: Readonly<Record<string, unknown>>): ReferenceIndexRecord {
  const rawKind = typeof reference.kind === "string" ? reference.kind : "unknown";
  const entityId = typeof reference.entityId === "string" ? reference.entityId : null;
  const targetKind = stableKind(rawKind);
  const targetKey = entityId === null || targetKind === null ? null : key(context, targetKind, entityId);
  const mnemonic = typeof evidence.mnemonic === "string" ? evidence.mnemonic : "";
  const relation = relationFor(rawKind, mnemonic);
  const completeEvidence = { ...evidence, targetKind: rawKind, targetEntityId: entityId };
  return { referenceId: digest([context.snapshotId, sourceKey, siteId, targetKey ?? rawKind, relation]),
    revisionKey: context.snapshotId, sourceKey, siteId, targetKey, targetText: null, relation,
    certainty: targetKey === null ? "unresolved" : "exact", pc, evidence: completeEvidence };
}

function relationFor(kind: string, mnemonic: string): ReferenceRelation {
  if (kind === "method" || kind === "function") return mnemonic.includes("CALL") ? "call" : "function";
  if (kind === "string") {
    if (/^(ST|DEFINE|SET).*(BYNAME|PROPERTY)/.test(mnemonic)) return "write";
    if (/(BYNAME|WITHNAME|PROPERTY)/.test(mnemonic)) return "read";
    return "string";
  }
  if (kind === "class") return "class";
  if (kind === "field") return "field";
  if (kind === "literal-array") return "literal-array";
  if (kind === "module-record" || kind === "module") return "module";
  return "unknown";
}

function stableKind(kind: string): StableEntityKind | null {
  if (kind === "method" || kind === "function") return "function";
  if (["module", "module-record", "class", "field", "string", "literal-array"].includes(kind)) return kind as StableEntityKind;
  return null;
}

interface KeyContext { readonly artifactId: string; readonly formatNamespace: string; readonly snapshotId: string }

function key(context: KeyContext, kind: StableEntityKind, entityId: string): string {
  return createEntityKey({ artifactId: context.artifactId, formatNamespace: context.formatNamespace,
    entityKind: kind, rawEntityId: entityId });
}

function entity(context: KeyContext, entityKey: string, kind: StableEntityKind, originalEntityId: string,
                parentKey: string | null, displayName: string | null, sourcePath: string | null,
                codeSize: number | null, hasBody: boolean, status: "decoded" | "partial" | "opaque"): EntityIndexRecord {
  return { snapshotId: context.snapshotId, entityKey, artifactId: context.artifactId, kind, originalEntityId,
    parentKey, displayName, sourcePath, codeSize, hasBody, status };
}

function progress(callback: ((progress: RawIndexProgress) => void) | undefined,
                  stage: RawIndexProgress["stage"], completed: number, total: number | null,
                  force = false): void {
  if (callback !== undefined && (force || completed === total || completed % 1_000 === 0)) {
    callback({ stage, completed, total });
  }
}

async function mapConcurrent<T, R>(items: readonly T[], concurrency: number,
                                   operation: (item: T) => Promise<R>): Promise<R[]> {
  const output = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    for (;;) {
      const index = next++;
      const item = items[index];
      if (item === undefined) return;
      output[index] = await operation(item);
    }
  }));
  return output;
}

function contained(root: string, child: string): string {
  const base = resolve(root); const candidate = resolve(base, child);
  if (candidate === base || !candidate.startsWith(`${base}/`)) throw new Error(`Raw shard path escapes its root: ${child}`);
  return candidate;
}

async function readRawManifestMetadata(path: string): Promise<Readonly<Record<string, unknown>>> {
  const size = (await stat(path)).size;
  const handle = await open(path, "r");
  try {
    const headLength = Math.min(size, 1024 * 1024);
    const tailLength = Math.min(size, 1024 * 1024);
    const head = Buffer.alloc(headLength);
    const tail = Buffer.alloc(tailLength);
    await handle.read(head, 0, head.length, 0);
    await handle.read(tail, 0, tail.length, Math.max(0, size - tailLength));
    const headText = head.toString("utf8");
    const tailText = tail.toString("utf8");
    return {
      artifact: extractJsonProperty(headText, "artifact"),
      producer: extractJsonProperty(headText, "producer"),
      status: extractJsonProperty(headText, "status"),
      storage: extractJsonProperty(headText, "storage"),
      coverage: extractJsonProperty(tailText, "coverage"),
      snapshotId: extractJsonProperty(tailText, "snapshotId"),
    };
  } finally {
    await handle.close();
  }
}

function extractJsonProperty(source: string, property: string): unknown {
  const marker = `"${property}"`;
  const propertyOffset = source.indexOf(marker);
  if (propertyOffset < 0) throw new Error(`Raw manifest metadata property is outside the bounded header/trailer: ${property}`);
  const colon = source.indexOf(":", propertyOffset + marker.length);
  if (colon < 0) throw new Error(`Raw manifest metadata property is malformed: ${property}`);
  let start = colon + 1;
  while (/\s/.test(source[start] ?? "")) start += 1;
  const first = source[start];
  if (first === '"') {
    let escaped = false;
    for (let index = start + 1; index < source.length; index += 1) {
      const character = source[index]!;
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') return JSON.parse(source.slice(start, index + 1)) as unknown;
    }
  } else if (first === "{" || first === "[") {
    let depth = 0; let inString = false; let escaped = false;
    for (let index = start; index < source.length; index += 1) {
      const character = source[index]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === '"') inString = false;
      } else if (character === '"') inString = true;
      else if (character === "{" || character === "[") depth += 1;
      else if (character === "}" || character === "]") {
        depth -= 1;
        if (depth === 0) return JSON.parse(source.slice(start, index + 1)) as unknown;
      }
    }
  }
  throw new Error(`Raw manifest metadata property is truncated: ${property}`);
}

function digest(parts: readonly string[]): string {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(`${part.length}:`).update(part);
  return `sha256:${hash.digest("hex")}`;
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}
function nullableObject(value: unknown): Record<string, unknown> | null { return value === null || value === undefined ? null : object(value, "value"); }
function array(value: unknown, label: string): readonly unknown[] { if (!Array.isArray(value)) throw new Error(`${label} must be an array`); return value; }
function text(value: unknown, label: string): string { if (typeof value !== "string" || value.length === 0) throw new Error(`${label} must be a non-empty string`); return value; }
function nullableText(value: unknown): string | null { return typeof value === "string" ? value : null; }
function integer(value: unknown, label: string): number { if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error(`${label} must be a non-negative integer`); return value as number; }
function safeNumber(value: string, label: string): number { const number = Number(value); if (!Number.isSafeInteger(number) || number < 0) throw new Error(`${label} is outside the supported range`); return number; }
function nullableSafeNumber(value: unknown): number | null { return typeof value === "string" ? safeNumber(value, "numeric value") : null; }
function numberArray(value: unknown, label: string): readonly number[] { if (!Array.isArray(value) || value.some((item) => !Number.isSafeInteger(item))) throw new Error(`${label} must be an integer array`); return value as number[]; }
function rawStatus(value: unknown): "decoded" | "partial" | "opaque" { return value === "partial" ? "partial" : value === "opaque" ? "opaque" : "decoded"; }
function decodeStatus(value: unknown): "exact" | "lossy" | "failed" { return value === "lossy" ? "lossy" : value === "failed" ? "failed" : "exact"; }
