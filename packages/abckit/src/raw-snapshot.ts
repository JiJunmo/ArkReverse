import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { analyzeRawAbcFile, type RawWorkerOptions, validateRawAbcAnalysis } from "./raw.js";
import type { RawAbcAnalysis, RawAbcDiagnostic, RawAbcEntity } from "./raw-model.js";
import type { RawCoverage, RawSnapshotDiagnostic, RawSnapshotProducer, RawSnapshotStatus,
  RawSnapshotClass, RawSnapshotField, RawSnapshotFunction, RawSnapshotV1 } from "./raw-snapshot-model.js";
import { loadBytecodeSemanticsCatalogForVersion } from "./semantics.js";
import {
  nativeExecutableName,
  resolveNativeExecutablePath,
  resolveRuntimeRoot,
} from "./runtime-root.js";

const workspace = resolveRuntimeRoot(import.meta.url);
const defaultRawWorker = resolve(workspace, nativeExecutableName("build/dev/native/arkr-raw-inspect"));
const manifestPath = resolve(workspace, "toolchains/manifest.lock.xml");

export async function analyzeRawAbcSnapshot(path: string, options: RawWorkerOptions = {}): Promise<RawSnapshotV1> {
  const analysis = await analyzeRawAbcFile(path, options);
  const worker = options.workerPath ?? process.env.ARKREVERSE_RAW_INSPECTOR ?? defaultRawWorker;
  const catalog = await loadBytecodeSemanticsCatalogForVersion(analysis.header.version.join("."));
  if (catalog === undefined) throw new Error("Raw analysis has no registered semantics catalog");
  const [parserBuildId, manifestHash] = await Promise.all([
    computeParserBuildId(worker),
    hashFile(manifestPath),
  ]);
  return assembleRawSnapshot(analysis, {
    profileId: catalog.profileId,
    parserBuildId,
    manifestHash,
    isaHash: hashCanonical(catalog),
  });
}

export function assembleRawSnapshot(analysis: RawAbcAnalysis, producer: RawSnapshotProducer): RawSnapshotV1 {
  const validationErrors = validateRawAbcAnalysis(analysis);
  if (validationErrors.length > 0) throw new Error(`Cannot assemble invalid raw analysis: ${validationErrors.join("; ")}`);
  if (analysis.artifact === undefined || analysis.entities === undefined || analysis.modules === undefined) {
    throw new Error("Raw analysis must be enriched with artifact identity and stable entities before assembly");
  }
  validateProducer(producer);
  const sourceClasses = sortByEntityId(analysis.classes).map((klass) => ({
    ...klass,
    fields: sortByEntityId(klass.fields),
    methods: sortByEntityId(klass.methods),
  }));
  const classes: RawSnapshotClass[] = sourceClasses.map(({ fields, methods, ...klass }) => ({
    ...klass,
    fieldEntityKeys: fields.map((field) => field.entityKey!),
    methodEntityKeys: methods.map((method) => method.entityKey!),
  }));
  const fields: RawSnapshotField[] = sortByEntityId(sourceClasses.flatMap((klass) =>
    klass.fields.map((field) => ({ ...field, parentEntityKey: klass.entityKey! }))));
  const functions: RawSnapshotFunction[] = sortByEntityId(sourceClasses.flatMap((klass) =>
    klass.methods.map((method) => toRawSnapshotFunction(method, klass.entityKey!))));
  const entities = [...analysis.entities].sort(compareEntities);
  const strings = sortByEntityId(analysis.strings);
  const literalArrays = sortByEntityId(analysis.literalArrays);
  const modules = [...analysis.modules].sort((left, right) => decimalCompare(left.recordEntityId, right.recordEntityId));
  const diagnostics = analysis.diagnostics.map(normalizeDiagnostic).sort(compareDiagnostics);
  const coverage = computeCoverage(analysis.header.classIndex.count, classes, fields, functions, entities,
    strings.length, literalArrays);
  const status = computeStatus(coverage, diagnostics);
  const unsigned = {
    schemaVersion: 1 as const,
    kind: "raw-snapshot" as const,
    canonicalization: "canonical-json-v1" as const,
    artifact: { artifactId: analysis.artifact.artifactId, size: analysis.fileSize,
      abcVersion: [...analysis.header.version] },
    producer: { ...producer }, status, header: analysis.header, entities, modules, classes, fields, functions,
    strings, literalArrays, diagnostics, coverage,
  };
  return { ...unsigned, snapshotId: hashCanonical(unsigned) };
}

export function toRawSnapshotFunction(method: RawAbcAnalysis["classes"][number]["methods"][number],
                                      parentEntityKey: string): RawSnapshotFunction {
  if (method.code === null) return { ...method, parentEntityKey, code: null };
  const instructions = method.code.decode.instructions.map((instruction) => {
    if (instruction.semantics === undefined) {
      throw new Error(`Method ${method.entityId} instruction ${instruction.pc} has no locked semantics`);
    }
    const { semantics, operands: sourceOperands, ...rawInstruction } = instruction;
    const operands = sourceOperands.map(({ semantic: _semantic, ...operand }) => operand);
    return { ...rawInstruction, instructionKey: `${method.entityKey!}@pc:${instruction.pc}`,
      operands, mnemonic: semantics.mnemonic,
      controlFlow: semantics.controlFlow, mayThrow: semantics.mayThrow,
      semanticsStatus: semantics.semanticsStatus, status: "decoded" as const };
  });
  return { ...method, parentEntityKey, code: { ...method.code,
    decode: { ...method.code.decode, instructions } } };
}

export function validateRawSnapshot(snapshot: RawSnapshotV1): readonly string[] {
  const errors: string[] = [];
  if (snapshot.schemaVersion !== 1 || snapshot.kind !== "raw-snapshot" ||
      snapshot.canonicalization !== "canonical-json-v1") errors.push("snapshot envelope is invalid");
  if (!/^sha256:[0-9a-f]{64}$/.test(snapshot.artifact.artifactId)) errors.push("artifactId is invalid");
  try {
    validateProducer(snapshot.producer);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  const { snapshotId: _snapshotId, ...unsigned } = snapshot;
  if (snapshot.snapshotId !== hashCanonical(unsigned)) errors.push("snapshotId does not match canonical snapshot content");
  if (!isSorted(snapshot.entities, compareEntities)) errors.push("entities are not stably sorted");
  if (!isSorted(snapshot.classes, (left, right) => decimalCompare(left.entityId, right.entityId)) ||
      !isSorted(snapshot.fields, (left, right) => decimalCompare(left.entityId, right.entityId))) {
    errors.push("classes or fields are not stably sorted");
  }
  if (!isSorted(snapshot.functions, (left, right) => decimalCompare(left.entityId, right.entityId))) {
    errors.push("functions are not stably sorted");
  }
  if (!isSorted(snapshot.strings, (left, right) => decimalCompare(left.entityId, right.entityId)) ||
      !isSorted(snapshot.literalArrays, (left, right) => decimalCompare(left.entityId, right.entityId)) ||
      !isSorted(snapshot.modules, (left, right) => decimalCompare(left.recordEntityId, right.recordEntityId))) {
    errors.push("modules, strings, or literal arrays are not stably sorted");
  }
  if (new Set(snapshot.entities.map((entity) => entity.entityKey)).size !== snapshot.entities.length) {
    errors.push("entity keys are not unique");
  }
  const entityKeys = new Set(snapshot.entities.map((entity) => entity.entityKey));
  const payloadKeys = [
    ...snapshot.classes.map((klass) => klass.entityKey),
    ...snapshot.fields.map((field) => field.entityKey),
    ...snapshot.functions.map((method) => method.entityKey),
    ...snapshot.strings.map((value) => value.entityKey),
    ...snapshot.literalArrays.map((value) => value.entityKey),
  ];
  if (payloadKeys.some((key) => key === undefined || !entityKeys.has(key))) {
    errors.push("an entity payload is absent from the entity directory");
  }
  const fieldsByParent = new Map<string, string[]>();
  const methodsByParent = new Map<string, string[]>();
  for (const field of snapshot.fields) appendKey(fieldsByParent, field.parentEntityKey, field.entityKey!);
  for (const method of snapshot.functions) appendKey(methodsByParent, method.parentEntityKey, method.entityKey!);
  for (const klass of snapshot.classes) {
    if (canonicalJson(klass.fieldEntityKeys) !== canonicalJson(fieldsByParent.get(klass.entityKey!) ?? []) ||
        canonicalJson(klass.methodEntityKeys) !== canonicalJson(methodsByParent.get(klass.entityKey!) ?? [])) {
      errors.push(`class ${klass.entityId} member keys differ from normalized payloads`);
    }
  }
  const instructionKeys = snapshot.functions.flatMap((method) => method.code?.decode.instructions.map(
    (instruction) => instruction.instructionKey) ?? []);
  if (new Set(instructionKeys).size !== instructionKeys.length) errors.push("instruction keys are not unique");
  for (const method of snapshot.functions) {
    for (const instruction of method.code?.decode.instructions ?? []) {
      if (instruction.instructionKey !== `${method.entityKey!}@pc:${instruction.pc}`) {
        errors.push(`function ${method.entityId} has an invalid instruction key at PC ${instruction.pc}`);
      }
    }
  }
  const expectedCoverage = computeCoverage(snapshot.header.classIndex.count, snapshot.classes, snapshot.fields,
    snapshot.functions, snapshot.entities, snapshot.strings.length, snapshot.literalArrays);
  if (canonicalJson(snapshot.coverage) !== canonicalJson(expectedCoverage)) errors.push("coverage does not match payload");
  if (canonicalJson(snapshot.status) !== canonicalJson(computeStatus(expectedCoverage, snapshot.diagnostics))) {
    errors.push("snapshot status does not match coverage and diagnostics");
  }
  return errors;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("canonical JSON does not support non-finite numbers");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => item === undefined ? "null" : canonicalJson(item)).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => compareText(left, right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  throw new Error(`canonical JSON does not support ${typeof value}`);
}

function computeCoverage(
  declaredClasses: number,
  classes: readonly RawSnapshotClass[],
  fields: readonly RawSnapshotField[],
  functions: readonly RawSnapshotFunction[],
  entities: readonly RawAbcEntity[],
  decodedStrings: number,
  literalArrays: RawAbcAnalysis["literalArrays"],
): RawCoverage {
  const codeFunctions = functions.filter((method) => method.code !== null);
  const complete = codeFunctions.filter((method) => method.code?.decode.status === "complete");
  const partial = codeFunctions.filter((method) => method.code?.decode.status === "partial");
  const totalCodeBytes = codeFunctions.reduce((total, method) => total + BigInt(method.code!.byteLength), 0n);
  const decodedCodeBytes = codeFunctions.reduce((total, method) => total + BigInt(method.code!.decode.decodedByteLength), 0n);
  const declaredFields = classes.reduce((total, klass) => total + klass.declaredFieldCount, 0);
  const enumeratedFields = fields.length;
  const declaredFunctions = classes.reduce((total, klass) => total + klass.declaredMethodCount, 0);
  const referencedStrings = entities.filter((entity) => entity.kind === "string").length;
  const referencedLiteralArrays = entities.filter((entity) => entity.kind === "literal-array").length;
  const decodedLiteralArrays = literalArrays.length;
  const debugComplete = functions.every((method) => method.debug.status === "present" || method.debug.status === "absent");
  const enumerationComplete = declaredClasses === classes.length && declaredFields === enumeratedFields &&
    declaredFunctions === functions.length && referencedStrings === decodedStrings &&
    referencedLiteralArrays === decodedLiteralArrays && literalArrays.every((value) => value.status === "decoded") &&
    partial.length === 0 && debugComplete;
  return {
    scope: "declared-containers-and-reachable-entity-closure",
    declaredEntities: entities.length,
    enumeratedEntities: entities.length,
    declaredClasses, enumeratedClasses: classes.length, declaredFields, enumeratedFields,
    declaredFunctions, enumeratedFunctions: functions.length, referencedStrings, decodedStrings,
    referencedLiteralArrays, decodedLiteralArrays, functionsWithBody: codeFunctions.length,
    functionsDecodedComplete: complete.length, functionsDecodedPartial: partial.length,
    functionsDecodedFailed: 0, decodedCodeBytes: decodedCodeBytes.toString(),
    totalCodeBytes: totalCodeBytes.toString(), enumerationComplete,
  };
}

function appendKey(index: Map<string, string[]>, parent: string, key: string): void {
  const values = index.get(parent);
  if (values === undefined) index.set(parent, [key]);
  else values.push(key);
}

function computeStatus(coverage: RawCoverage, diagnostics: readonly RawSnapshotDiagnostic[]): RawSnapshotStatus {
  const hasError = diagnostics.some((diagnostic) => diagnostic.severity === "error");
  return { execution: "completed", result: coverage.enumerationComplete && !hasError ? "complete" : "partial" };
}

function normalizeDiagnostic(diagnostic: RawAbcDiagnostic): RawSnapshotDiagnostic {
  const decode = diagnostic.code.includes("DECODE") || diagnostic.code.includes("OPCODE") ||
    diagnostic.code.includes("INSTRUCTION");
  return { ...diagnostic, severity: diagnostic.code === "FILE_SIZE_UNAVAILABLE" ? "warning" : "error",
    stage: diagnostic.code === "OPEN_FAILED" ? "open" : decode ? "decode" : "enumerate",
    entityKey: null, pc: null };
}

function validateProducer(producer: RawSnapshotProducer): void {
  if (producer.profileId.length === 0) throw new Error("producer profileId is empty");
  for (const [name, value] of Object.entries(producer).filter(([name]) => name !== "profileId")) {
    if (!/^sha256:[0-9a-f]{64}$/.test(value)) throw new Error(`producer ${name} is not a SHA-256 identity`);
  }
}

async function computeParserBuildId(worker: string): Promise<string> {
  const ownPath = fileURLToPath(import.meta.url);
  const rawPath = fileURLToPath(new URL("./raw.js", import.meta.url));
  const bytes = await Promise.all([readFile(resolveNativeExecutablePath(worker)), readFile(ownPath), readFile(rawPath)]);
  const hash = createHash("sha256");
  for (const value of bytes) {
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(value.length));
    hash.update(length).update(value);
  }
  return `sha256:${hash.digest("hex")}`;
}

async function hashFile(path: string): Promise<string> {
  return `sha256:${createHash("sha256").update(await readFile(path)).digest("hex")}`;
}

function hashCanonical(value: unknown): string {
  return `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
}

function sortByEntityId<T extends { readonly entityId: string }>(values: readonly T[]): T[] {
  return [...values].sort((left, right) => decimalCompare(left.entityId, right.entityId));
}

function decimalCompare(left: string, right: string): number {
  const a = BigInt(left);
  const b = BigInt(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareEntities(left: RawAbcEntity, right: RawAbcEntity): number {
  return decimalCompare(left.rawEntityId, right.rawEntityId) || compareText(left.kind, right.kind);
}

function compareDiagnostics(left: RawSnapshotDiagnostic, right: RawSnapshotDiagnostic): number {
  return (left.fileOffset === undefined ? -1 : Number(BigInt(left.fileOffset))) -
    (right.fileOffset === undefined ? -1 : Number(BigInt(right.fileOffset))) || compareText(left.code, right.code);
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isSorted<T>(values: readonly T[], compare: (left: T, right: T) => number): boolean {
  return values.every((value, index) => index === 0 || compare(values[index - 1]!, value) <= 0);
}
