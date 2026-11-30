import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { createEntityKey, type StableEntityKind } from "./entity-key.js";
import { readAbcHeader, requireAbcProfile } from "./abc-header.js";
import { sha256File } from "./file-digest.js";
import type { RawAbcAnalysis, RawAbcCode, RawAbcDebugInfo, RawAbcEntity, RawAbcInstruction,
  RawAbcMethod, RawAbcOperand } from "./raw-model.js";
import { indexBytecodeSemantics, loadBytecodeSemanticsCatalog, loadBytecodeSemanticsCatalogForVersion,
  type BytecodeOperandSemantics,
  type BytecodeSemantics, type BytecodeSemanticsCatalog } from "./semantics.js";
import {
  nativeExecutableName,
  nativeSubprocessEnv,
  resolveNativeInvocation,
  resolveRuntimeRoot,
} from "./runtime-root.js";

const execFileAsync = promisify(execFile);
const workspace = resolveRuntimeRoot(import.meta.url);
const defaultRawWorker = resolve(workspace, nativeExecutableName("build/dev/native/arkr-raw-inspect"));

export interface RawWorkerOptions {
  readonly workerPath?: string;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
}

export async function analyzeRawAbcFile(path: string, options: RawWorkerOptions = {}): Promise<RawAbcAnalysis> {
  const absolutePath = resolve(path);
  const worker = options.workerPath ?? process.env.ARKREVERSE_RAW_INSPECTOR ?? defaultRawWorker;
  const [header, artifactId] = await Promise.all([readAbcHeader(absolutePath), sha256File(absolutePath)]);
  const catalog = await loadBytecodeSemanticsCatalogForVersion(header.versionText) ??
    await rejectUnregisteredProfile(header);
  let stdout: string;
  try {
    const invocation = resolveNativeInvocation(worker, [absolutePath]);
    ({ stdout } = await execFileAsync(invocation.file, invocation.args, {
      encoding: "utf8",
      timeout: options.timeoutMs ?? 30_000,
      maxBuffer: options.maxOutputBytes ?? 64 * 1024 * 1024,
      env: nativeSubprocessEnv(),
    }));
  } catch (error) {
    const output = getErrorOutput(error);
    if (output === undefined) {
      throw new Error(`Raw ABC worker failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    stdout = output;
  }
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch (error) {
    throw new Error(`Raw ABC worker returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(value) || value.schemaVersion !== 1 || value.kind !== "raw-analysis" ||
      !Array.isArray(value.classes) || !Array.isArray(value.diagnostics)) {
    throw new Error("Raw ABC worker response does not match raw-analysis schema version 1");
  }
  const analysis = value as unknown as RawAbcAnalysis;
  const errors = validateRawAbcAnalysis(analysis);
  if (errors.length > 0) throw new Error(`Raw ABC worker response failed validation: ${errors.join("; ")}`);
  return enrichRawAnalysis(analysis, catalog, artifactId);
}

export function enrichRawAnalysis(
  analysis: RawAbcAnalysis,
  catalog: BytecodeSemanticsCatalog,
  artifactId: string,
): RawAbcAnalysis {
  const fileVersion = analysis.header.version.join(".");
  if (catalog.isaVersion !== fileVersion) {
    throw new Error(`Bytecode semantics profile ${catalog.profileId}/${catalog.isaVersion} does not match ABC ${fileVersion}`);
  }
  const semanticsByOpcode = indexBytecodeSemantics(catalog);
  const formatNamespace = `panda-abc:dynamic:${fileVersion}`;
  const entityKey = (kind: StableEntityKind, rawEntityId: string): string =>
    createEntityKey({ artifactId, formatNamespace, entityKind: kind, rawEntityId });
  const enrichMethod = createMethodEnricher(catalog, semanticsByOpcode, entityKey);
  const classes = analysis.classes.map((klass) => {
    const classKey = entityKey(klass.module ? "module" : "class", klass.entityId);
    return {
      ...klass,
      entityKey: classKey,
      fields: klass.fields.map((field) => ({
        ...field,
        entityKey: entityKey("field", field.entityId),
        type: field.type.entityId === null
          ? field.type
          : { ...field.type, entityKey: entityKey("class", field.type.entityId) },
        value: field.value === null || field.value.reference === undefined
          ? field.value
          : { ...field.value, reference: field.value.reference.entityId === null
              ? { ...field.value.reference, entityKey: null }
              : { ...field.value.reference,
                  entityKey: entityKey(field.value.reference.kind, field.value.reference.entityId) } },
      })),
      methods: klass.methods.map(enrichMethod),
    };
  });
  const strings = analysis.strings.map((value) => ({ ...value, entityKey: entityKey("string", value.entityId) }));
  const literalArrays = analysis.literalArrays.map((value) => ({
    ...value,
    entityKey: entityKey("literal-array", value.entityId),
    values: value.values.map((literal) => literal.reference === undefined ? literal : {
      ...literal,
      reference: literal.reference.entityId === null
        ? { ...literal.reference, entityKey: null }
        : { ...literal.reference,
            entityKey: entityKey(stableKindForReference(literal.reference.kind), literal.reference.entityId) },
    }),
  }));
  const modules = classes.filter((klass) => klass.module).map((klass) => ({
    entityKey: klass.entityKey!,
    recordEntityId: klass.entityId,
    recordName: klass.name,
    displayName: moduleDisplayName(klass.name),
    fieldEntityKeys: klass.fields.map((field) => field.entityKey!),
    functionEntityKeys: klass.methods.map((method) => method.entityKey!),
  }));
  return {
    ...analysis,
    artifact: { artifactId, formatNamespace },
    classes,
    modules,
    strings,
    literalArrays,
    entities: buildEntityDirectory(classes, strings, literalArrays),
  };
}

/** Create a reusable per-function enricher for Raw shard consumers. */
export function createRawMethodEnricher(
  catalog: BytecodeSemanticsCatalog,
  artifactId: string,
): (method: RawAbcMethod) => RawAbcMethod {
  const formatNamespace = `panda-abc:dynamic:${catalog.isaVersion}`;
  const entityKey = (kind: StableEntityKind, rawEntityId: string): string =>
    createEntityKey({ artifactId, formatNamespace, entityKind: kind, rawEntityId });
  return createMethodEnricher(catalog, indexBytecodeSemantics(catalog), entityKey);
}

function createMethodEnricher(
  catalog: BytecodeSemanticsCatalog,
  semanticsByOpcode: ReadonlyMap<number, BytecodeSemantics>,
  entityKey: (kind: StableEntityKind, rawEntityId: string) => string,
): (method: RawAbcMethod) => RawAbcMethod {
  return (method) => ({
    ...method,
    entityKey: entityKey("function", method.entityId),
    ...enrichMethodDebugAndCode(method, catalog, semanticsByOpcode, entityKey),
  });
}

async function rejectUnregisteredProfile(header: Awaited<ReturnType<typeof readAbcHeader>>): Promise<never> {
  const active = await loadBytecodeSemanticsCatalog(); requireAbcProfile(header, active.profileId, active.isaVersion);
  throw new Error("Unreachable profile resolution state");
}

function enrichMethodDebugAndCode(
  method: RawAbcMethod,
  catalog: BytecodeSemanticsCatalog,
  semanticsByOpcode: ReadonlyMap<number, BytecodeSemantics>,
  entityKey: (kind: StableEntityKind, rawEntityId: string) => string,
): Pick<RawAbcMethod, "debug" | "code"> {
  const debugString = <T extends { readonly entityId: string }>(value: T): T & { readonly entityKey: string } =>
    ({ ...value, entityKey: entityKey("string", value.entityId) });
  const debug: RawAbcDebugInfo = {
    ...method.debug,
    sourceFile: method.debug.sourceFile === null ? null : debugString(method.debug.sourceFile),
    sourceCode: method.debug.sourceCode === null ? null : debugString(method.debug.sourceCode),
    positions: method.debug.positions.map((position) => ({
      ...position,
      sourceFileEntityKey: position.sourceFileEntityId === null
        ? null : entityKey("string", position.sourceFileEntityId),
    })),
    localVariables: method.debug.localVariables.map((local) => ({
      ...local,
      name: debugString(local.name),
      type: debugString(local.type),
      typeSignature: local.typeSignature === null ? null : debugString(local.typeSignature),
    })),
  };
  return { debug, code: method.code === null ? null
    : enrichCode(method.code, catalog, semanticsByOpcode, entityKey, debug) };
}

function enrichCode(
  code: RawAbcCode,
  catalog: BytecodeSemanticsCatalog,
  semanticsByOpcode: ReadonlyMap<number, BytecodeSemantics>,
  entityKey: (kind: StableEntityKind, rawEntityId: string) => string,
  debug: RawAbcDebugInfo,
): RawAbcCode {
  const positions = debug.positions;
  const posCount = positions.length;
  let instructions: RawAbcInstruction[];
  if (posCount === 0) {
    instructions = code.decode.instructions.map((instruction) =>
      enrichInstruction(instruction, code, catalog, semanticsByOpcode, entityKey));
  } else {
    const posPcs = positions.map((p) => Number(p.pc));
    let monotonicPos = posPcs.every((n) => Number.isSafeInteger(n));
    if (monotonicPos) {
      for (let i = 1; i < posCount; i += 1) {
        if (posPcs[i]! < posPcs[i - 1]!) { monotonicPos = false; break; }
      }
    }
    if (monotonicPos) {
      let cursor = 0;
      let prevInstPc = -1;
      instructions = code.decode.instructions.map((rawInst) => {
        const enriched = enrichInstruction(rawInst, code, catalog, semanticsByOpcode, entityKey);
        const pc = Number(enriched.pc);
        if (!Number.isSafeInteger(pc)) return attachSourceLocationFallback(enriched, debug);
        if (pc < prevInstPc) cursor = 0;
        prevInstPc = pc;
        while (cursor < posCount && posPcs[cursor]! <= pc) cursor += 1;
        if (cursor === 0) return enriched;
        const selected = positions[cursor - 1]!;
        return {
          ...enriched,
          sourceLocation: {
            positionPc: selected.pc, line: selected.line, column: selected.column,
            sourceFileEntityId: selected.sourceFileEntityId,
            sourceFileEntityKey: selected.sourceFileEntityKey ?? null,
            evidence: "debug-position",
          },
        };
      });
    } else {
      instructions = code.decode.instructions.map((instruction) =>
        attachSourceLocationFallback(enrichInstruction(instruction, code, catalog, semanticsByOpcode, entityKey), debug));
    }
  }
  const instructionPcs = new Set(instructions.map((instruction) => instruction.pc));
  const page = (code.decode as unknown as { readonly page?: {
    readonly offset: number; readonly returned: number; readonly total: number } }).page;
  const completeInstructionWindow = page === undefined || page.offset === 0 && page.returned === page.total;
  if (completeInstructionWindow) {
    for (const instruction of instructions) {
      for (const target of instruction.targets ?? []) {
        if (!instructionPcs.has(target)) {
          throw new Error(`${instruction.opcode.name} target ${target} is not an instruction boundary`);
        }
      }
    }
  }
  return { ...code, decode: { ...code.decode, instructions } };
}

function attachSourceLocationFallback(instruction: RawAbcInstruction, debug: RawAbcDebugInfo): RawAbcInstruction {
  let selected: RawAbcDebugInfo["positions"][number] | undefined;
  const pc = BigInt(instruction.pc);
  for (const position of debug.positions) {
    if (BigInt(position.pc) > pc) break;
    selected = position;
  }
  if (selected === undefined) return instruction;
  return { ...instruction, sourceLocation: {
    positionPc: selected.pc, line: selected.line, column: selected.column,
    sourceFileEntityId: selected.sourceFileEntityId,
    sourceFileEntityKey: selected.sourceFileEntityKey ?? null,
    evidence: "debug-position",
  } };
}

function enrichInstruction(
  instruction: RawAbcInstruction,
  code: RawAbcCode,
  catalog: BytecodeSemanticsCatalog,
  semanticsByOpcode: ReadonlyMap<number, BytecodeSemantics>,
  entityKey: (kind: StableEntityKind, rawEntityId: string) => string,
): RawAbcInstruction {
  const semantics = semanticsByOpcode.get(instruction.opcode.value);
  if (semantics === undefined) throw new Error(`Opcode ${instruction.opcode.value} is absent from the semantics catalog`);
  if (semantics.opcodeName !== instruction.opcode.name || semantics.format.displayName !== instruction.format ||
      semantics.format.byteSize !== instruction.size || semantics.mayThrow !== instruction.canThrow) {
    throw new Error(`Opcode ${instruction.opcode.name} does not match the locked semantics catalog`);
  }
  const terminator = semantics.controlFlow !== "fallthrough";
  if (terminator !== instruction.terminator) {
    throw new Error(`Opcode ${instruction.opcode.name} terminator flag does not match the locked semantics catalog`);
  }
  const operands = instruction.operands.map((operand) => enrichOperand(operand, semantics, entityKey));
  const targets = semantics.relativePcOperandIndices.map((index) => {
    const operand = instruction.operands.find((candidate) => candidate.kind === "immediate" && candidate.index === index);
    if (operand?.signedValue === undefined) throw new Error(`${instruction.opcode.name} lacks relative PC operand ${index}`);
    const target = BigInt(instruction.pc) + BigInt(operand.signedValue);
    if (target < 0n || target >= BigInt(code.byteLength)) {
      throw new Error(`${instruction.opcode.name} target ${target} is outside its code item`);
    }
    return target.toString();
  });
  return {
    ...instruction,
    operands,
    targets,
    semantics: {
      profileId: catalog.profileId,
      isaVersion: catalog.isaVersion,
      mnemonic: semantics.mnemonic,
      accumulator: semantics.accumulator,
      properties: semantics.properties,
      exceptions: semantics.exceptions,
      mayThrow: semantics.mayThrow,
      controlFlow: semantics.controlFlow,
      semanticsStatus: semantics.semanticsStatus,
    },
  };
}

function enrichOperand(
  operand: RawAbcOperand,
  instruction: BytecodeSemantics,
  entityKey: (kind: StableEntityKind, rawEntityId: string) => string,
): RawAbcOperand {
  const expectedKind = operand.kind === "vreg" ? "register" : operand.kind === "id" ? "entity-id" : "immediate";
  const semantics = instruction.operands.find((candidate) =>
    candidate.kind === expectedKind && candidate.encodedIndex === operand.index);
  if (semantics === undefined || semantics.bitWidth !== operand.bitWidth) {
    throw new Error(`${instruction.opcodeName} operand ${operand.kind}${operand.index} does not match the catalog`);
  }
  const relative = operand.kind === "immediate" && instruction.relativePcOperandIndices.includes(operand.index);
  if (semantics.referenceKind === undefined) {
    if (operand.reference !== undefined) throw new Error(`${instruction.opcodeName} has an unexpected native entity reference`);
    return { ...operand, semantic: operandSemantics(semantics, relative) };
  }
  if (operand.reference === undefined || operand.reference.kind !== semantics.referenceKind) {
    throw new Error(`${instruction.opcodeName} native reference kind does not match the semantics catalog`);
  }
  const stableKind = stableKindForReference(semantics.referenceKind);
  const reference = operand.reference.entityId === null
    ? { ...operand.reference, entityKey: null }
    : { ...operand.reference, entityKey: entityKey(stableKind, operand.reference.entityId) };
  return { ...operand, reference, semantic: operandSemantics(semantics, relative) };
}

function buildEntityDirectory(
  classes: RawAbcAnalysis["classes"],
  strings: RawAbcAnalysis["strings"],
  literalArrays: RawAbcAnalysis["literalArrays"],
): readonly RawAbcEntity[] {
  const entities = new Map<string, RawAbcEntity>();
  const add = (entity: RawAbcEntity): void => {
    const current = entities.get(entity.entityKey);
    if (current === undefined || (current.status === "opaque" && entity.status === "decoded")) {
      entities.set(entity.entityKey, entity);
    }
  };
  for (const klass of classes) {
    add({ entityKey: klass.entityKey!, kind: klass.module ? "module" : "class", rawEntityId: klass.entityId, fileOffset: klass.fileOffset,
      parentEntityKey: null, displayName: klass.name, hasBody: !klass.external, status: "decoded" });
    for (const field of klass.fields) {
      add({ entityKey: field.entityKey!, kind: "field", rawEntityId: field.entityId, fileOffset: field.fileOffset,
        parentEntityKey: klass.entityKey!, displayName: field.name, hasBody: field.value !== null, status: "decoded" });
      if (field.type.entityId !== null && field.type.entityKey != null) {
        add({ entityKey: field.type.entityKey, kind: "class", rawEntityId: field.type.entityId,
          fileOffset: field.type.entityId, parentEntityKey: null, displayName: field.type.descriptor,
          hasBody: false, status: "opaque" });
      }
    }
    for (const method of klass.methods) {
      add({ entityKey: method.entityKey!, kind: "function", rawEntityId: method.entityId, fileOffset: method.fileOffset,
        parentEntityKey: klass.entityKey!, displayName: method.name, hasBody: method.code !== null, status: "decoded" });
      for (const instruction of method.code?.decode.instructions ?? []) {
        for (const operand of instruction.operands) {
          const reference = operand.reference;
          if (reference?.entityId === null || reference?.entityId === undefined || reference.entityKey == null) continue;
          const kind = reference.kind === "unknown" ? "unknown" : stableKindForReference(reference.kind);
          if (kind === "unknown") continue;
          add({ entityKey: reference.entityKey, kind, rawEntityId: reference.entityId, fileOffset: reference.entityId,
            parentEntityKey: null, displayName: null, hasBody: false, status: "opaque" });
        }
      }
    }
  }
  for (const value of strings) {
    add({ entityKey: value.entityKey!, kind: "string", rawEntityId: value.entityId, fileOffset: value.entityId,
      parentEntityKey: null, displayName: value.displayText, hasBody: true, status: "decoded" });
  }
  for (const value of literalArrays) {
    add({ entityKey: value.entityKey!, kind: "literal-array", rawEntityId: value.entityId, fileOffset: value.entityId,
      parentEntityKey: null, displayName: null, hasBody: true, status: value.status });
    for (const literal of value.values) {
      const reference = literal.reference;
      if (reference?.entityId === null || reference?.entityId === undefined || reference.entityKey == null) continue;
      const kind = stableKindForReference(reference.kind);
      add({ entityKey: reference.entityKey, kind, rawEntityId: reference.entityId, fileOffset: reference.entityId,
        parentEntityKey: null, displayName: null, hasBody: false, status: "opaque" });
    }
  }
  return [...entities.values()].sort((left, right) => {
    const byId = BigInt(left.rawEntityId) < BigInt(right.rawEntityId) ? -1 : BigInt(left.rawEntityId) > BigInt(right.rawEntityId) ? 1 : 0;
    return byId || left.kind.localeCompare(right.kind);
  });
}

function moduleDisplayName(descriptor: string): string {
  return descriptor.startsWith("L") && descriptor.endsWith(";") ? descriptor.slice(1, -1) : descriptor;
}

function stableKindForReference(referenceKind: Exclude<NonNullable<RawAbcOperand["reference"]>["kind"], "unknown">): StableEntityKind {
  if (referenceKind === "method") return "function";
  if (referenceKind === "type") return "class";
  return referenceKind;
}

function operandSemantics(operand: BytecodeOperandSemantics, relative: boolean): NonNullable<RawAbcOperand["semantic"]> {
  const base = {
    name: operand.name,
    kind: relative ? "relative-pc" as const : operand.kind,
    reads: operand.reads,
    writes: operand.writes,
    valueType: operand.valueType,
  };
  return operand.referenceKind === undefined ? base : { ...base, referenceKind: operand.referenceKind };
}

export function validateRawAbcAnalysis(analysis: RawAbcAnalysis): readonly string[] {
  const errors: string[] = [];
  const fileSize = decimal(analysis.fileSize, "fileSize", errors);
  const header = analysis.header;
  if (!isRecord(header)) return ["header is absent"];
  const declaredSize = decimal(header.declaredFileSize, "header.declaredFileSize", errors);
  if (fileSize !== undefined && declaredSize !== undefined && fileSize !== declaredSize) {
    errors.push("header declared file size differs from fileSize");
  }
  if (!Array.isArray(header.version) || header.version.length !== 4 ||
      !header.version.every((item) => Number.isInteger(item) && item >= 0 && item <= 255)) {
    errors.push("header version is not four bytes");
  }
  if (!Array.isArray(analysis.classes)) return [...errors, "classes is not an array"];
  if (!Array.isArray(analysis.strings)) errors.push("strings is not an array");
  if (!Array.isArray(analysis.literalArrays)) errors.push("literalArrays is not an array");
  for (const klass of analysis.classes) {
    if (!isRecord(klass) || !Array.isArray(klass.methods) || !Array.isArray(klass.fields)) {
      errors.push("class does not contain fields and methods arrays");
      continue;
    }
    const classOffset = decimal(klass.fileOffset, "class.fileOffset", errors);
    checkOffset(classOffset, fileSize, "class.fileOffset", errors);
    if (klass.declaredFieldCount !== klass.fields.length) errors.push("class field count differs from declared count");
    if (klass.declaredMethodCount !== klass.methods.length) errors.push("class method count differs from declared count");
    const fieldNames = new Set(klass.fields.map((field) => field.name));
    if (klass.module !== (fieldNames.has("moduleRecordIdx") && fieldNames.has("scopeNames"))) {
      errors.push(`class ${klass.name} module marker is inconsistent with its fields`);
    }
    for (const field of klass.fields) validateField(field, klass.entityId as string, fileSize, errors);
    for (const method of klass.methods as readonly RawAbcMethod[]) validateMethod(method, fileSize, errors);
  }
  validateEntityPayloads(analysis, fileSize, errors);
  return errors;
}

function validateField(
  field: RawAbcAnalysis["classes"][number]["fields"][number],
  classEntityId: string,
  fileSize: bigint | undefined,
  errors: string[],
): void {
  const prefix = `field ${typeof field.name === "string" ? field.name : "?"}`;
  const id = decimal(field.entityId, `${prefix}.entityId`, errors);
  const offset = decimal(field.fileOffset, `${prefix}.fileOffset`, errors);
  checkOffset(id, fileSize, `${prefix}.entityId`, errors);
  checkOffset(offset, fileSize, `${prefix}.fileOffset`, errors);
  if (field.entityId !== field.fileOffset) errors.push(`${prefix} EntityId differs from file offset`);
  if (field.classEntityId !== classEntityId) errors.push(`${prefix} owner differs from containing class`);
  decimal(field.nameEntityId, `${prefix}.nameEntityId`, errors);
  if (!isRecord(field.type) || typeof field.type.name !== "string") errors.push(`${prefix} type is invalid`);
  else {
    decimal(field.type.encoding, `${prefix}.type.encoding`, errors);
    if (field.type.entityId !== null) {
      const typeId = decimal(field.type.entityId, `${prefix}.type.entityId`, errors);
      checkOffset(typeId, fileSize, `${prefix}.type.entityId`, errors);
    }
  }
  if (field.value === null) return;
  if (!Number.isInteger(field.value.bitWidth) || ![8, 16, 32, 64].includes(field.value.bitWidth) ||
      typeof field.value.valueBitsHex !== "string" || !/^[0-9a-f]+$/.test(field.value.valueBitsHex) ||
      field.value.valueBitsHex.length !== field.value.bitWidth / 4) {
    errors.push(`${prefix} value bits are invalid`);
  }
  const unsignedValue = decimal(field.value.unsignedValue, `${prefix}.value`, errors);
  if (unsignedValue !== undefined && /^[0-9a-f]+$/.test(field.value.valueBitsHex) &&
      BigInt(`0x${field.value.valueBitsHex}`) !== unsignedValue) {
    errors.push(`${prefix} value bits differ from its unsigned value`);
  }
  if (field.value.signedValue !== undefined && !/^(0|-?[1-9][0-9]*)$/.test(field.value.signedValue)) {
    errors.push(`${prefix} signed value is not canonical decimal`);
  }
  if (field.value.reference?.entityId !== null && field.value.reference?.entityId !== undefined) {
    const referenceId = decimal(field.value.reference.entityId, `${prefix}.value.reference`, errors);
    checkOffset(referenceId, fileSize, `${prefix}.value.reference`, errors);
  }
}

function validateEntityPayloads(analysis: RawAbcAnalysis, fileSize: bigint | undefined, errors: string[]): void {
  if (!Array.isArray(analysis.strings) || !Array.isArray(analysis.literalArrays)) return;
  const stringIds = new Set<string>();
  for (const value of analysis.strings) {
    const id = decimal(value.entityId, "string.entityId", errors);
    checkOffset(id, fileSize, "string.entityId", errors);
    if (stringIds.has(value.entityId)) errors.push(`duplicate string entity ${value.entityId}`);
    stringIds.add(value.entityId);
    decodedLength(value.mutf8BytesBase64, `string ${value.entityId}.mutf8BytesBase64`, errors);
    if (!Number.isInteger(value.utf16Length) || value.utf16Length < 0) errors.push(`string ${value.entityId} has invalid UTF-16 length`);
  }
  const literalArrayIds = new Set<string>();
  for (const value of analysis.literalArrays) {
    const id = decimal(value.entityId, "literalArray.entityId", errors);
    checkOffset(id, fileSize, "literalArray.entityId", errors);
    if (literalArrayIds.has(value.entityId)) errors.push(`duplicate literal-array entity ${value.entityId}`);
    literalArrayIds.add(value.entityId);
    if (value.declaredComponentCount !== null &&
        (!Number.isInteger(value.declaredComponentCount) || value.declaredComponentCount < 0)) {
      errors.push(`literal array ${value.entityId} has invalid component count`);
    }
    if (!Array.isArray(value.values)) {
      errors.push(`literal array ${value.entityId} values is not an array`);
      continue;
    }
    for (let index = 0; index < value.values.length; index += 1) {
      const literal = value.values[index]!;
      if (literal.index !== index) errors.push(`literal array ${value.entityId} value indices are not contiguous`);
      if (!isRecord(literal.tag) || !Number.isInteger(literal.tag.value) || literal.tag.value < 0 ||
          literal.tag.value > 255 || typeof literal.tag.name !== "string") {
        errors.push(`literal array ${value.entityId} has invalid tag at value ${index}`);
      }
      if (!Number.isInteger(literal.bitWidth) || ![8, 16, 32, 64].includes(literal.bitWidth)) {
        errors.push(`literal array ${value.entityId} has invalid bit width at value ${index}`);
      }
      if (typeof literal.encodedBitsHex !== "string" || !/^[0-9a-f]+$/.test(literal.encodedBitsHex) ||
          literal.encodedBitsHex.length !== literal.bitWidth / 4) {
        errors.push(`literal array ${value.entityId} encoded bits do not match width at value ${index}`);
      }
      decimal(literal.unsignedValue, `literal array ${value.entityId} value ${index}`, errors);
      if (literal.reference?.entityId !== null && literal.reference?.entityId !== undefined) {
        const referenceId = decimal(literal.reference.entityId, `literal array ${value.entityId} reference`, errors);
        checkOffset(referenceId, fileSize, `literal array ${value.entityId} reference`, errors);
      }
    }
  }
  for (const klass of analysis.classes) {
    for (const field of klass.fields) {
      if (!stringIds.has(field.nameEntityId)) errors.push(`field ${field.entityId} name is absent from strings`);
      const reference = field.value?.reference;
      if (reference?.entityId === null || reference?.entityId === undefined) continue;
      if (reference.kind === "string" && !stringIds.has(reference.entityId)) {
        errors.push(`field ${field.entityId} references absent string ${reference.entityId}`);
      }
      if (reference.kind === "literal-array" && !literalArrayIds.has(reference.entityId)) {
        errors.push(`field ${field.entityId} references absent literal array ${reference.entityId}`);
      }
    }
    for (const method of klass.methods) {
      const debugStrings = [method.debug.sourceFile, method.debug.sourceCode,
        ...method.debug.localVariables.flatMap((local) => [local.name, local.type, local.typeSignature])];
      for (const value of debugStrings) {
        if (value !== null && !stringIds.has(value.entityId)) {
          errors.push(`method ${method.entityId} references absent debug string ${value.entityId}`);
        }
      }
      for (const position of method.debug.positions) {
        if (position.sourceFileEntityId !== null && !stringIds.has(position.sourceFileEntityId)) {
          errors.push(`method ${method.entityId} position references absent source file ${position.sourceFileEntityId}`);
        }
      }
      for (const instruction of method.code?.decode.instructions ?? []) {
        for (const operand of instruction.operands) {
          const reference = operand.reference;
          if (reference?.entityId === null || reference?.entityId === undefined) continue;
          const referenceId = decimal(reference.entityId, "operand.reference.entityId", errors);
          checkOffset(referenceId, fileSize, "operand.reference.entityId", errors);
          if (reference.kind === "string" && !stringIds.has(reference.entityId)) {
            errors.push(`referenced string ${reference.entityId} is absent from strings`);
          }
          if (reference.kind === "literal-array" && !literalArrayIds.has(reference.entityId)) {
            errors.push(`referenced literal array ${reference.entityId} is absent from literalArrays`);
          }
        }
      }
    }
  }
  for (const literalArray of analysis.literalArrays) {
    for (const value of literalArray.values) {
      const reference = value.reference;
      if (reference?.entityId === null || reference?.entityId === undefined) continue;
      if (reference.kind === "string" && !stringIds.has(reference.entityId)) {
        errors.push(`literal array ${literalArray.entityId} references absent string ${reference.entityId}`);
      }
      if (reference.kind === "literal-array" && !literalArrayIds.has(reference.entityId)) {
        errors.push(`literal array ${literalArray.entityId} references absent literal array ${reference.entityId}`);
      }
    }
  }
}

function validateMethod(method: RawAbcMethod, fileSize: bigint | undefined, errors: string[]): void {
  const prefix = `method ${typeof method.name === "string" ? method.name : "?"}`;
  const methodOffset = decimal(method.fileOffset, `${prefix}.fileOffset`, errors);
  checkOffset(methodOffset, fileSize, `${prefix}.fileOffset`, errors);
  validateDebugInfo(method.debug, method.code?.byteLength, fileSize, prefix, errors);
  if (method.code === null) {
    if (!Array.isArray(method.exceptions) || method.exceptions.length > 0) errors.push(`${prefix} has exceptions without code`);
    return;
  }
  validateCode(method.code, method.exceptions, fileSize, prefix, errors);
}

function validateDebugInfo(
  debug: RawAbcDebugInfo,
  codeByteLength: string | undefined,
  fileSize: bigint | undefined,
  prefix: string,
  errors: string[],
): void {
  if (!isRecord(debug) || !["present", "absent", "partial", "failed"].includes(debug.status) ||
      !Array.isArray(debug.positions) || !Array.isArray(debug.localVariables)) {
    errors.push(`${prefix} debug info is invalid`);
    return;
  }
  if (debug.entityId !== null) checkOffset(decimal(debug.entityId, `${prefix}.debug.entityId`, errors), fileSize,
    `${prefix}.debug.entityId`, errors);
  if (debug.sourceFile !== null && (!isRecord(debug.sourceFile) ||
      typeof debug.sourceFile.displayText !== "string")) errors.push(`${prefix} debug source file string is invalid`);
  else if (debug.sourceFile !== null) decimal(debug.sourceFile.entityId, `${prefix}.debug.sourceFile.string`, errors);
  if (debug.sourceCode !== null && !isRecord(debug.sourceCode)) errors.push(`${prefix} debug source code reference is invalid`);
  else if (debug.sourceCode !== null) decimal(debug.sourceCode.entityId, `${prefix}.debug.sourceCode.string`, errors);
  if (debug.status === "absent" && (debug.entityId !== null || debug.positions.length > 0 ||
      debug.localVariables.length > 0)) errors.push(`${prefix} absent debug info contains payload`);
  const limit = codeByteLength === undefined ? undefined : decimal(codeByteLength, `${prefix}.code.byteLength`, errors);
  let previousPc = -1n;
  for (const position of debug.positions) {
    const pc = decimal(position.pc, `${prefix}.debug.position.pc`, errors);
    if (pc !== undefined && (pc < previousPc || (limit !== undefined && pc > limit))) {
      errors.push(`${prefix} debug positions are unordered or outside code`);
    }
    if (pc !== undefined) previousPc = pc;
    if (!Number.isInteger(position.line) ||
        (position.column !== null && (!Number.isInteger(position.column) || position.column < 0))) {
      errors.push(`${prefix} debug source position is invalid`);
    }
    if (position.sourceFileEntityId !== null) decimal(position.sourceFileEntityId,
      `${prefix}.debug.position.sourceFileEntityId`, errors);
  }
  for (const local of debug.localVariables) {
    if (!Number.isInteger(local.register)) errors.push(`${prefix} debug local register is invalid`);
    const start = decimal(local.startPc, `${prefix}.debug.local.startPc`, errors);
    const end = decimal(local.endPcExclusive, `${prefix}.debug.local.endPcExclusive`, errors);
    checkRange(start, end, limit, `${prefix} debug local range`, errors);
    for (const value of [local.name, local.type, local.typeSignature]) {
      if (value !== null && (!isRecord(value) || typeof value.displayText !== "string")) {
        errors.push(`${prefix} debug local string is invalid`);
      } else if (value !== null) decimal(value.entityId, `${prefix}.debug.local.string`, errors);
    }
  }
}

function validateCode(
  code: RawAbcCode,
  tries: RawAbcMethod["exceptions"],
  fileSize: bigint | undefined,
  prefix: string,
  errors: string[],
): void {
  const byteLength = decimal(code.byteLength, `${prefix}.code.byteLength`, errors);
  const start = decimal(code.instructionFileOffset, `${prefix}.code.instructionFileOffset`, errors);
  if (start !== undefined && byteLength !== undefined && fileSize !== undefined && start + byteLength > fileSize) {
    errors.push(`${prefix} code bytes extend beyond the file`);
  }
  if (byteLength !== undefined && BigInt(decodedLength(code.bytesBase64, `${prefix}.code.bytesBase64`, errors)) !== byteLength) {
    errors.push(`${prefix} code Base64 length differs from byteLength`);
  }
  if (!isRecord(code.decode) || !Array.isArray(code.decode.instructions)) {
    errors.push(`${prefix} decode does not contain instructions`);
    return;
  }
  let expectedPc = 0n;
  for (const instruction of code.decode.instructions) {
    const pc = decimal(instruction.pc, `${prefix}.instruction.pc`, errors);
    const offset = decimal(instruction.fileOffset, `${prefix}.instruction.fileOffset`, errors);
    if (pc !== undefined && pc !== expectedPc) errors.push(`${prefix} instruction PCs are not contiguous`);
    if (pc !== undefined && start !== undefined && offset !== start + pc) errors.push(`${prefix} instruction file offset is inconsistent`);
    if (!Number.isInteger(instruction.size) || instruction.size <= 0) errors.push(`${prefix} instruction size is invalid`);
    else {
      if (decodedLength(instruction.bytesBase64, `${prefix}.instruction.bytesBase64`, errors) !== instruction.size) {
        errors.push(`${prefix} instruction Base64 length differs from size`);
      }
      expectedPc += BigInt(instruction.size);
    }
    if (!Array.isArray(instruction.operands)) errors.push(`${prefix} instruction operands is not an array`);
    else for (const operand of instruction.operands) {
      if (!Number.isInteger(operand.bitWidth) || operand.bitWidth <= 0 || operand.bitWidth > 64) {
        errors.push(`${prefix} operand bit width is invalid`);
      }
      if (typeof operand.encodedBitsHex !== "string" || !/^[0-9a-f]+$/.test(operand.encodedBitsHex) ||
          operand.encodedBitsHex.length !== Math.ceil(operand.bitWidth / 4)) {
        errors.push(`${prefix} operand encoded bits do not match bit width`);
      }
      decimal(operand.value, `${prefix}.operand.value`, errors);
      if (operand.kind === "id") {
        if (!isRecord(operand.reference)) errors.push(`${prefix} id operand has no resolved reference`);
        else if (operand.reference.entityId !== null) decimal(operand.reference.entityId, `${prefix}.operand.reference.entityId`, errors);
      }
    }
  }
  const decoded = decimal(code.decode.decodedByteLength, `${prefix}.decode.decodedByteLength`, errors);
  if (decoded !== undefined && decoded !== expectedPc) errors.push(`${prefix} decoded byte length differs from instructions`);
  if (code.decode.status === "complete" && byteLength !== undefined && expectedPc !== byteLength) {
    errors.push(`${prefix} complete decode does not cover all code bytes`);
  }
  if (!Array.isArray(tries)) {
    errors.push(`${prefix} exceptions is not an array`);
    return;
  }
  if (tries.length !== code.declaredTryCount) errors.push(`${prefix} try count differs from declared count`);
  for (const tryBlock of tries) {
    const protectedStart = decimal(tryBlock.protected.startPc, `${prefix}.try.startPc`, errors);
    const protectedEnd = decimal(tryBlock.protected.endPc, `${prefix}.try.endPc`, errors);
    checkRange(protectedStart, protectedEnd, byteLength, `${prefix} protected range`, errors);
    for (const catchBlock of tryBlock.catches) {
      const handlerStart = decimal(catchBlock.handler.startPc, `${prefix}.catch.startPc`, errors);
      const handlerEnd = catchBlock.handler.endPc === null
        ? undefined
        : decimal(catchBlock.handler.endPc, `${prefix}.catch.endPc`, errors);
      if (handlerStart !== undefined && byteLength !== undefined && handlerStart >= byteLength) {
        errors.push(`${prefix} handler start is outside the code item`);
      }
      if (catchBlock.handler.endPc !== null) {
        checkRange(handlerStart, handlerEnd, byteLength, `${prefix} handler range`, errors);
      }
    }
  }
}

function checkRange(start: bigint | undefined, end: bigint | undefined, limit: bigint | undefined, label: string, errors: string[]): void {
  if (start !== undefined && end !== undefined && (start > end || (limit !== undefined && end > limit))) {
    errors.push(`${label} is outside the code item`);
  }
}

function checkOffset(offset: bigint | undefined, size: bigint | undefined, label: string, errors: string[]): void {
  if (offset !== undefined && size !== undefined && offset >= size) errors.push(`${label} is outside the file`);
}

function decimal(value: unknown, label: string, errors: string[]): bigint | undefined {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) {
    errors.push(`${label} is not a canonical unsigned decimal string`);
    return undefined;
  }
  return BigInt(value);
}

function decodedLength(value: unknown, label: string, errors: string[]): number {
  if (typeof value !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    errors.push(`${label} is not canonical Base64`);
    return -1;
  }
  return Buffer.from(value, "base64").length;
}

function getErrorOutput(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined;
  const stdout = error.stdout;
  if (typeof stdout === "string" && stdout.trim().length > 0) return stdout;
  if (Buffer.isBuffer(stdout) && stdout.length > 0) return stdout.toString("utf8");
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
