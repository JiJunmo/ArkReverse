import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { inspectPackage, readArtifact, type AnalysisSession } from "@arkreverse/ingest";
import type { AbcAnalysis, AbcArtifactAnalysis, AbcBasicBlock, AbcFunction } from "./model.js";
import { readAbcHeader, requireAbcProfile } from "./abc-header.js";
import { loadBytecodeSemanticsCatalog, loadBytecodeSemanticsCatalogForVersion } from "./semantics.js";
import {
  nativeExecutableName,
  nativeSubprocessEnv,
  resolveNativeInvocation,
  resolveRuntimeRoot,
} from "./runtime-root.js";

const execFileAsync = promisify(execFile);
const workspace = resolveRuntimeRoot(import.meta.url);
const defaultWorker = join(workspace, "build", "dev", "native", nativeExecutableName("arkr-abckit-inspect"));

export interface AbcWorkerOptions {
  readonly workerPath?: string;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
}

export async function analyzeAbcFile(path: string, options: AbcWorkerOptions = {}): Promise<AbcAnalysis> {
  const absolutePath = resolve(path);
  const header = await readAbcHeader(absolutePath);
  const catalog = await loadBytecodeSemanticsCatalogForVersion(header.versionText);
  if (catalog === undefined) {
    const active = await loadBytecodeSemanticsCatalog(); requireAbcProfile(header, active.profileId, active.isaVersion);
  }
  const worker = options.workerPath ?? process.env.ARKREVERSE_ABCKIT_INSPECTOR ?? defaultWorker;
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
      throw new Error(`AbcKit worker failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    stdout = output;
  }
  return parseWorkerOutput(stdout);
}

export async function analyzeAbcBytes(bytes: Uint8Array, options: AbcWorkerOptions = {}): Promise<AbcAnalysis> {
  const temporary = await mkdtemp(join(tmpdir(), "arkreverse-abc-"));
  try {
    const path = join(temporary, "artifact.abc");
    await writeFile(path, bytes, { mode: 0o600 });
    return await analyzeAbcFile(path, options);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function analyzePackageAbcs(
  inputPath: string,
  session?: AnalysisSession,
  options: AbcWorkerOptions = {},
): Promise<readonly AbcArtifactAnalysis[]> {
  const inspected = session ?? await inspectPackage(inputPath);
  const results: AbcArtifactAnalysis[] = [];
  for (const artifact of inspected.package.artifacts) {
    if (artifact.kind !== "abc") continue;
    const bytes = await readArtifact(inputPath, artifact);
    const analysis = await analyzeAbcBytes(bytes, options);
    results.push({ artifact, analysis: { ...analysis, filePath: artifact.path } });
  }
  return results;
}

function getErrorOutput(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("stdout" in error)) return undefined;
  const stdout = error.stdout;
  if (typeof stdout === "string" && stdout.trim().length > 0) return stdout;
  if (Buffer.isBuffer(stdout) && stdout.length > 0) return stdout.toString("utf8");
  return undefined;
}

function parseWorkerOutput(output: string): AbcAnalysis {
  let value: unknown;
  try {
    value = JSON.parse(output);
  } catch (error) {
    throw new Error(`AbcKit worker returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof value !== "object" || value === null || !("schemaVersion" in value) || value.schemaVersion !== 1 ||
      !("modules" in value) || !Array.isArray(value.modules) || !("diagnostics" in value) ||
      !Array.isArray(value.diagnostics)) {
    throw new Error("AbcKit worker response does not match schema version 1");
  }
  const analysis = value as AbcAnalysis;
  const structuralErrors = validateAbcAnalysis(analysis);
  if (structuralErrors.length > 0) {
    throw new Error(`AbcKit worker response failed structural validation: ${structuralErrors.join("; ")}`);
  }
  return analysis;
}

export function validateAbcAnalysis(analysis: AbcAnalysis): readonly string[] {
  const errors: string[] = [];
  if (!Array.isArray(analysis.modules)) return ["modules is not an array"];
  for (const module of analysis.modules) {
    if (!isRecord(module) || !Array.isArray(module.functions) || !Array.isArray(module.classes)) {
      errors.push("module does not contain function and class arrays");
      continue;
    }
    const functions: unknown[] = [...module.functions];
    for (const klass of module.classes) {
      if (!isRecord(klass) || !Array.isArray(klass.methods)) {
        errors.push("class does not contain a methods array");
        continue;
      }
      functions.push(...klass.methods);
    }
    for (const candidate of functions) {
      if (!hasGraphShape(candidate)) {
        errors.push("function graph fields do not match schema version 1");
        continue;
      }
      errors.push(...validateFunctionGraph(candidate).map((message) => `${candidate.scope}::${candidate.name}: ${message}`));
    }
  }
  return errors;
}

function hasGraphShape(value: unknown): value is AbcFunction {
  if (!isRecord(value) || typeof value.name !== "string" || typeof value.backendRawName !== "string" ||
      typeof value.scope !== "string" ||
      typeof value.graphStatus !== "string" || !Number.isInteger(value.declaredBlockCount) ||
      !(value.entryBlockId === null || Number.isInteger(value.entryBlockId)) ||
      !(value.endBlockId === null || Number.isInteger(value.endBlockId)) ||
      !isIntegerArray(value.parameterIds) || !Array.isArray(value.basicBlocks) || !Array.isArray(value.edges) ||
      !isRecord(value.validation) || typeof value.validation.status !== "string" ||
      !isStringArray(value.validation.errors)) return false;
  return value.basicBlocks.every(hasBlockShape) &&
    value.edges.every((edge) => isRecord(edge) && Number.isInteger(edge.from) && Number.isInteger(edge.to) &&
      Number.isInteger(edge.successorIndex) && typeof edge.kind === "string" && typeof edge.evidence === "string");
}

function hasBlockShape(block: unknown): block is AbcBasicBlock {
  if (!isRecord(block) || !Number.isInteger(block.id) || !Number.isInteger(block.rpoIndex) ||
      !Number.isInteger(block.declaredInstructionCount) ||
      !(block.immediateDominatorId === null || Number.isInteger(block.immediateDominatorId)) ||
      !isIntegerArray(block.predecessors) || !isIntegerArray(block.successors) ||
      !Array.isArray(block.instructions)) return false;
  const flags = block.flags;
  if (!isRecord(flags)) return false;
  if (!["start", "end", "loopHead", "loopPreheader", "tryBegin", "tryBody", "tryEnd", "catchBegin", "catchBody"]
    .every((key) => typeof flags[key] === "boolean")) return false;
  return block.instructions.every((instruction) => isRecord(instruction) && Number.isInteger(instruction.id) &&
    Number.isInteger(instruction.opcode) && typeof instruction.opcodeName === "string" &&
    (instruction.conditionCode === null || Number.isInteger(instruction.conditionCode)) &&
    Number.isInteger(instruction.typeId) &&
    (instruction.bytecodePc === null || isDecimal(instruction.bytecodePc)) && isIntegerArray(instruction.inputs) &&
    Array.isArray(instruction.phiInputs) && instruction.phiInputs.every((input) => isRecord(input) &&
      Number.isInteger(input.inputIndex) &&
      (input.predecessorIndex === null || (typeof input.predecessorIndex === "number" &&
        Number.isInteger(input.predecessorIndex) && input.predecessorIndex >= 0)) &&
      (input.throwableInstructionId === null ||
        (typeof input.throwableInstructionId === "number" && Number.isInteger(input.throwableInstructionId) &&
         input.throwableInstructionId >= 0))) &&
    isIntegerArray(instruction.users) && isStringArray(instruction.immediates) &&
    isIntegerArray(instruction.immediateBitWidths) &&
    instruction.immediateBitWidths.length === instruction.immediates.length &&
    instruction.immediateBitWidths.every((width) => [0, 4, 8, 16, 32, 64].includes(width)) &&
    isRecord(instruction.payload) &&
    (instruction.payload.stringValue === null || typeof instruction.payload.stringValue === "string") &&
    (instruction.payload.functionBackendRawName === null ||
      typeof instruction.payload.functionBackendRawName === "string") &&
    typeof instruction.payload.literalArray === "boolean" &&
    (instruction.payload.className === null || typeof instruction.payload.className === "string") &&
    (instruction.payload.constantBitsHex === null ||
      (typeof instruction.payload.constantBitsHex === "string" &&
       /^[0-9a-f]+$/.test(instruction.payload.constantBitsHex))));
}

function validateFunctionGraph(functionInfo: AbcFunction): readonly string[] {
  const errors: string[] = [];
  const blockIds = new Set<number>();
  const instructionIds = new Set<number>();
  const successorPairs = new Map<string, number>();
  const predecessorPairs = new Map<string, number>();
  const edgeSlots = new Set<string>();
  if (functionInfo.graphStatus === "decoded" && functionInfo.basicBlocks.length !== functionInfo.declaredBlockCount) {
    errors.push("declared block count differs from copied block count");
  }
  functionInfo.basicBlocks.forEach((block, rpoIndex) => {
    if (block.rpoIndex !== rpoIndex) errors.push("RPO indices are not contiguous");
    if (blockIds.has(block.id)) errors.push("duplicate block ID");
    blockIds.add(block.id);
    if (block.instructions.length !== block.declaredInstructionCount) {
      errors.push("declared instruction count differs from copied count");
    }
    for (const successor of block.successors) increment(successorPairs, `${block.id}:${successor}`);
    for (const predecessor of block.predecessors) increment(predecessorPairs, `${predecessor}:${block.id}`);
    for (const instruction of block.instructions) {
      if (instructionIds.has(instruction.id)) errors.push("duplicate instruction ID");
      instructionIds.add(instruction.id);
      if ((functionInfo.isa === "dynamic" && instruction.opcodeName === "IF") !==
          (instruction.conditionCode !== null) ||
          (instruction.conditionCode !== null && (instruction.conditionCode < 1 || instruction.conditionCode > 12))) {
        errors.push("dynamic IF condition code is absent, out of range, or attached to a non-IF instruction");
      }
      if (instruction.opcodeName !== "PHI" && instruction.opcodeName !== "CATCHPHI" &&
          instruction.phiInputs.length !== 0) errors.push("non-Phi instruction has Phi input metadata");
      if ((instruction.opcodeName === "PHI" || instruction.opcodeName === "CATCHPHI") &&
          (instruction.phiInputs.length !== instruction.inputs.length ||
           instruction.phiInputs.some((input, index) => input.inputIndex !== index))) {
        errors.push("Phi input metadata does not cover input indices exactly");
      }
      if (instruction.opcodeName === "PHI" && instruction.phiInputs.some((input) =>
        input.predecessorIndex === null || input.predecessorIndex < 0 ||
        input.predecessorIndex >= block.predecessors.length || input.throwableInstructionId !== null)) {
        errors.push("Phi input metadata has an invalid predecessor slot");
      }
      if (instruction.opcodeName === "CATCHPHI" && instruction.phiInputs.some((input) =>
        input.predecessorIndex !== null)) errors.push("CatchPhi input metadata claims a normal predecessor slot");
    }
  });
  for (const block of functionInfo.basicBlocks) {
    if (block.immediateDominatorId !== null && !blockIds.has(block.immediateDominatorId)) {
      errors.push("immediate dominator references an unknown block");
    }
    if (block.predecessors.some((id) => !blockIds.has(id))) errors.push("predecessor references an unknown block");
    if (block.successors.some((id) => !blockIds.has(id))) errors.push("successor references an unknown block");
    for (const instruction of block.instructions) {
      if (instruction.inputs.some((id) => !instructionIds.has(id))) {
        errors.push("instruction input references an unknown instruction");
      }
      if (instruction.users.some((id) => !instructionIds.has(id))) {
        errors.push("instruction user references an unknown instruction");
      }
      if (instruction.users.some((id, index) => index > 0 && instruction.users[index - 1]! > id)) {
        errors.push("instruction users are not sorted");
      }
      for (const userId of instruction.users) {
        const user = functionInfo.basicBlocks.flatMap((item) => item.instructions)
          .find((item) => item.id === userId);
        if (user !== undefined && !user.inputs.includes(instruction.id)) {
          errors.push("instruction user/input relationship is inconsistent");
        }
      }
    }
  }
  for (const edge of functionInfo.edges) {
    const slot = `${edge.from}:${edge.successorIndex}`;
    if (edgeSlots.has(slot)) errors.push("duplicate successor edge slot");
    edgeSlots.add(slot);
    const source = functionInfo.basicBlocks.find((block) => block.id === edge.from);
    if (source === undefined || source.successors[edge.successorIndex] !== edge.to) {
      errors.push("edge does not match its source successor slot");
    }
  }
  for (const block of functionInfo.basicBlocks) {
    block.successors.forEach((_, index) => {
      if (!edgeSlots.has(`${block.id}:${index}`)) errors.push("successor slot has no edge");
    });
  }
  if (!sameCounts(successorPairs, predecessorPairs)) errors.push("predecessor/successor multiplicities differ");
  if (functionInfo.parameterIds.some((id) => !instructionIds.has(id))) {
    errors.push("parameter references an unknown instruction");
  }
  if (functionInfo.graphStatus === "decoded") {
    if (functionInfo.entryBlockId === null || !blockIds.has(functionInfo.entryBlockId)) errors.push("entry block is absent");
    if (functionInfo.endBlockId === null || !blockIds.has(functionInfo.endBlockId)) errors.push("end block is absent");
    const starts = functionInfo.basicBlocks.filter((block) => block.flags.start);
    const ends = functionInfo.basicBlocks.filter((block) => block.flags.end);
    if (starts.length !== 1 || starts[0]?.id !== functionInfo.entryBlockId) {
      errors.push("start block flag does not uniquely match entry block");
    }
    if (ends.length !== 1 || ends[0]?.id !== functionInfo.endBlockId) {
      errors.push("end block flag does not uniquely match end block");
    }
    if (functionInfo.validation.status !== "valid" || functionInfo.validation.errors.length > 0) {
      errors.push("decoded graph does not carry a successful native validation");
    }
  }
  return errors;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIntegerArray(value: unknown): value is number[] {
  return Array.isArray(value) && value.every((item) => Number.isInteger(item));
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isDecimal(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value);
}

function increment(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function sameCounts(left: Map<string, number>, right: Map<string, number>): boolean {
  return left.size === right.size && [...left].every(([key, count]) => right.get(key) === count);
}
