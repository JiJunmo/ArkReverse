import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { analyzeAbcFile, validateAbcAnalysis, type AbcWorkerOptions } from "./analyze.js";
import type { AbcAnalysis, AbcFunction, AbcInstruction } from "./model.js";
import { analyzeRawAbcSnapshot, canonicalJson, validateRawSnapshot } from "./raw-snapshot.js";
import type { RawWorkerOptions } from "./raw.js";
import type { RawSnapshotFunction, RawSnapshotInstruction, RawSnapshotV1 } from "./raw-snapshot-model.js";
import type { GraphCoverage, GraphFunctionBinding, GraphSnapshotDiagnostic, GraphSnapshotFunction,
  GraphNodeOrigin, GraphNodePayload, GraphPhiInputBinding, GraphSnapshotEdge, GraphSnapshotProducer,
  GraphSnapshotV1 } from "./graph-snapshot-model.js";
import {
  nativeExecutableName,
  resolveNativeExecutablePath,
  resolveRuntimeRoot,
} from "./runtime-root.js";

const workspace = resolveRuntimeRoot(import.meta.url);
const defaultGraphWorker = resolve(workspace, nativeExecutableName("build/dev/native/arkr-abckit-inspect"));

export interface GraphSnapshotOptions {
  readonly graph?: AbcWorkerOptions;
  readonly raw?: RawWorkerOptions;
}

export async function analyzeGraphAbcSnapshot(path: string, options: GraphSnapshotOptions = {}): Promise<GraphSnapshotV1> {
  const worker = resolveNativeExecutablePath(options.graph?.workerPath ?? process.env.ARKREVERSE_ABCKIT_INSPECTOR ?? defaultGraphWorker);
  const [analysis, rawSnapshot, workerBytes, sourceBytes] = await Promise.all([
    analyzeAbcFile(path, options.graph),
    analyzeRawAbcSnapshot(path, options.raw),
    readFile(worker),
    readFile(fileURLToPath(import.meta.url)),
  ]);
  const graphWorkerBuildId = hashFramed([workerBytes, sourceBytes]);
  return assembleGraphSnapshot(analysis, rawSnapshot, {
    profileId: rawSnapshot.producer.profileId,
    graphWorkerBuildId,
    manifestHash: rawSnapshot.producer.manifestHash,
    abckitApiVersion: analysis.apiVersion,
  });
}

export function assembleGraphSnapshot(
  analysis: AbcAnalysis,
  rawSnapshot: RawSnapshotV1,
  producer: GraphSnapshotProducer,
): GraphSnapshotV1 {
  const graphErrors = validateAbcAnalysis(analysis);
  const rawErrors = validateRawSnapshot(rawSnapshot);
  if (graphErrors.length > 0) throw new Error(`Cannot assemble invalid graph analysis: ${graphErrors.join("; ")}`);
  if (rawErrors.length > 0) throw new Error(`Cannot bind invalid raw snapshot: ${rawErrors.join("; ")}`);
  validateProducer(producer);
  if (canonicalJson(analysis.fileVersion) !== canonicalJson(rawSnapshot.artifact.abcVersion)) {
    throw new Error("Raw and graph ABC versions differ");
  }

  const diagnostics: GraphSnapshotDiagnostic[] = analysis.diagnostics.map((item) => ({
    severity: "error", stage: "graph", code: item.code, functionGraphKey: null,
    message: `${item.context}: ${item.message} (status=${item.status})`,
  }));
  const functions: GraphSnapshotFunction[] = [];
  let ordinal = 0;
  for (const module of analysis.modules) {
    const values = [
      ...module.classes.flatMap((klass) => klass.methods),
      ...module.functions,
    ];
    for (const functionInfo of values) {
      const binding = bindFunction(module.name, functionInfo, rawSnapshot.functions);
      const fallbackSeed = { artifactId: rawSnapshot.artifact.artifactId, module: module.name,
        scope: functionInfo.scope, name: functionInfo.name, role: functionInfo.role, ordinal };
      const functionGraphKey = binding.rawFunctionEntityKey ?? `graph-function:${hashCanonical(fallbackSeed)}`;
      const rawFunction = binding.status === "bound"
        ? rawSnapshot.functions.find((item) => item.entityKey === binding.rawFunctionEntityKey) : undefined;
      functions.push(copyFunction(module.name, functionInfo, binding, functionGraphKey, rawFunction, rawSnapshot));
      if (binding.status !== "bound") {
        diagnostics.push({ severity: "warning", stage: "bind",
          code: binding.status === "ambiguous" ? "RAW_GRAPH_BINDING_AMBIGUOUS" : "RAW_GRAPH_BINDING_UNAVAILABLE",
          functionGraphKey, message: binding.reason });
      }
      ordinal += 1;
    }
  }
  functions.sort((left, right) => compareText(left.functionGraphKey, right.functionGraphKey));
  diagnostics.sort((left, right) => compareText(left.code, right.code) ||
    compareText(left.functionGraphKey ?? "", right.functionGraphKey ?? "") || compareText(left.message, right.message));
  const coverage = computeCoverage(functions);
  const result = coverage.failedFunctions === coverage.enumeratedFunctions && coverage.enumeratedFunctions > 0
    ? "failed" as const : coverage.complete ? "complete" as const : "partial" as const;
  const unsigned = {
    schemaVersion: 1 as const, kind: "graph-snapshot" as const,
    canonicalization: "canonical-json-v1" as const,
    artifact: rawSnapshot.artifact, rawSnapshotId: rawSnapshot.snapshotId,
    producer: { ...producer }, status: { execution: "completed" as const, result },
    functions, diagnostics, coverage,
  };
  return { ...unsigned, snapshotId: hashCanonical(unsigned) };
}

function bindFunction(moduleName: string, functionInfo: AbcFunction,
                      rawFunctions: readonly RawSnapshotFunction[]): GraphFunctionBinding {
  const candidates = functionInfo.backendRawName.length === 0 ? []
    : rawFunctions.filter((item) => `${moduleName}.${item.name}` === functionInfo.backendRawName);
  const keys = candidates.map((item) => item.entityKey!).sort(compareText);
  if (candidates.length === 1) {
    const method = candidates[0]!;
    return { status: "bound", evidence: "pinned-backend-side-table",
      rawFunctionEntityKey: method.entityKey!, rawMethodEntityId: method.entityId,
      candidateEntityKeys: keys,
      reason: "The pinned backend full pandasm identifier exactly matches one raw method identifier." };
  }
  return { status: candidates.length > 1 ? "ambiguous" : "unbound", evidence: "none",
    rawFunctionEntityKey: null, rawMethodEntityId: null, candidateEntityKeys: keys,
    reason: candidates.length > 1
      ? `The backend side-table identifier matched ${candidates.length} raw methods and is not unique.`
      : "No raw method exactly matches the pinned backend side-table identifier." };
}

function copyFunction(moduleName: string, source: AbcFunction, binding: GraphFunctionBinding,
                      functionGraphKey: string, rawFunction: RawSnapshotFunction | undefined,
                      rawSnapshot: RawSnapshotV1): GraphSnapshotFunction {
  const rawInstructions = rawFunction?.code?.decode.instructions ?? [];
  const rawByPc = new Map(rawInstructions.map((instruction) => [instruction.pc, instruction]));
  const pcUseCounts = new Map<string, number>();
  for (const instruction of source.basicBlocks.flatMap((block) => block.instructions)) {
    if (instruction.bytecodePc !== null && !isSyntheticOpcode(instruction.opcodeName)) {
      pcUseCounts.set(instruction.bytecodePc, (pcUseCounts.get(instruction.bytecodePc) ?? 0) + 1);
    }
  }
  const edges: GraphSnapshotEdge[] = source.edges.map((edge) => ({ ...edge,
    edgeKey: `${functionGraphKey}:edge:${edge.from}:${edge.successorIndex}:${edge.to}`,
    fromBlockKey: `${functionGraphKey}:bb:${edge.from}`,
    toBlockKey: `${functionGraphKey}:bb:${edge.to}`,
  }));
  const nodeIds = new Set(source.basicBlocks.flatMap((block) => block.instructions.map((item) => item.id)));
  const basicBlocks = source.basicBlocks.map((block) => ({ ...block,
    blockKey: `${functionGraphKey}:bb:${block.id}`,
    instructions: block.instructions.map((instruction) => {
      const origin = createNodeOrigin(instruction.bytecodePc, instruction.opcodeName, binding, rawInstructions,
        rawByPc, pcUseCounts);
      return { ...instruction, nodeKey: `${functionGraphKey}:ir:${instruction.id}`,
        phiInputs: createPhiInputBindings(instruction, block.id, block.predecessors, edges, functionGraphKey,
          nodeIds),
        payload: createPayload(instruction, origin, rawByPc.get(instruction.bytecodePc ?? ""), rawSnapshot,
          moduleName), origin };
    }),
  }));
  const phiNodes = basicBlocks.flatMap((block) => block.instructions).filter((instruction) =>
    instruction.opcodeName === "PHI");
  const phiInputs = phiNodes.flatMap((instruction) => instruction.phiInputs);
  const boundPhiInputs = phiInputs.filter((input) => input.status === "bound").length;
  return { functionGraphKey, moduleName, name: source.name, backendRawName: source.backendRawName,
    role: source.role, scope: source.scope,
    binding, graphStatus: source.graphStatus, status: source.status, isa: source.isa,
    declaredBlockCount: source.declaredBlockCount, entryBlockId: source.entryBlockId,
    endBlockId: source.endBlockId, parameterIds: [...source.parameterIds], basicBlocks, edges,
    validation: source.validation,
    phiInputEdgeBinding: { status: phiNodes.length === 0 ? "not-applicable" :
      boundPhiInputs === phiInputs.length ? "complete" : "partial",
      phiNodes: phiNodes.length, totalInputs: phiInputs.length, boundInputs: boundPhiInputs,
      reason: phiNodes.length === 0 ? "The function has no ordinary Phi nodes." :
        boundPhiInputs === phiInputs.length
          ? "Every Phi input's pinned backend predecessor slot resolves to one unique CFG edge."
          : "At least one backend Phi predecessor slot does not resolve to one unique copied CFG edge." } };
}

function createPhiInputBindings(source: AbcInstruction, blockId: number, predecessors: readonly number[],
                                edges: readonly GraphSnapshotEdge[], functionGraphKey: string,
                                nodeIds: ReadonlySet<number>): GraphPhiInputBinding[] {
  return source.phiInputs.map((input) => {
    const inputNodeKey = `${functionGraphKey}:ir:${source.inputs[input.inputIndex]!}`;
    if (source.opcodeName === "PHI") {
      const predecessorId = input.predecessorIndex === null ? undefined : predecessors[input.predecessorIndex];
      const candidates = predecessorId === undefined ? [] : edges.filter((edge) =>
        edge.from === predecessorId && edge.to === blockId);
      const bound = predecessorId !== undefined && candidates.length === 1;
      return { inputIndex: input.inputIndex, inputNodeKey, kind: "predecessor-edge" as const,
        predecessorBlockKey: predecessorId === undefined ? null : `${functionGraphKey}:bb:${predecessorId}`,
        edgeKey: bound ? candidates[0]!.edgeKey : null, throwableNodeKey: null,
        status: bound ? "bound" as const : "partial" as const, evidence: "pinned-backend-phi-slot" as const,
        reason: bound ? "The backend Phi input slot resolves to one unique incoming CFG edge."
          : `The backend predecessor slot resolves to ${candidates.length} incoming CFG edges.` };
    }
    const throwableId = input.throwableInstructionId;
    const bound = throwableId !== null && nodeIds.has(throwableId);
    return { inputIndex: input.inputIndex, inputNodeKey, kind: "throwable" as const,
      predecessorBlockKey: null, edgeKey: null,
      throwableNodeKey: bound ? `${functionGraphKey}:ir:${throwableId}` : null,
      status: bound ? "bound" as const : "partial" as const, evidence: "pinned-backend-throwable" as const,
      reason: bound ? "The backend CatchPhi input names its throwable IR instruction."
        : "The backend CatchPhi throwable instruction is absent from the copied partial graph." };
  });
}

function createPayload(source: AbcInstruction, origin: GraphNodeOrigin,
                       rawInstruction: RawSnapshotInstruction | undefined, rawSnapshot: RawSnapshotV1,
                       moduleName: string): GraphSnapshotFunction["basicBlocks"][number]["instructions"][number]["payload"] {
  const values: GraphNodePayload[] = [];
  const reference = (kind: "string" | "method" | "literal-array" | "type") => {
    const matches = rawInstruction?.operands.filter((operand) => operand.reference?.kind === kind &&
      operand.reference.entityKey != null) ?? [];
    return matches.length === 1 ? matches[0]!.reference!.entityKey! : null;
  };
  if (source.payload.stringValue !== null) {
    const candidate = reference("string");
    const rawString = rawSnapshot.strings.find((item) => item.entityKey === candidate);
    const rawEntityKey = origin.precision === "instruction-exact" && rawString?.displayText === source.payload.stringValue
      ? candidate : null;
    values.push({ kind: "string", rawEntityKey, displayText: source.payload.stringValue,
      evidence: rawEntityKey === null ? "abckit-getter" : "abckit-getter+raw-origin" });
  }
  if (source.payload.functionBackendRawName !== null) {
    const candidate = reference("method");
    const rawFunction = rawSnapshot.functions.find((item) => item.entityKey === candidate);
    const rawEntityKey = origin.precision === "instruction-exact" && rawFunction !== undefined &&
      `${moduleName}.${rawFunction.name}` === source.payload.functionBackendRawName ? candidate : null;
    values.push({ kind: "function", rawEntityKey, backendRawName: source.payload.functionBackendRawName,
      evidence: rawEntityKey === null ? "abckit-getter" : "abckit-getter+raw-origin" });
  }
  if (source.payload.literalArray) {
    const candidate = reference("literal-array");
    const exists = rawSnapshot.literalArrays.some((item) => item.entityKey === candidate);
    const rawEntityKey = origin.precision === "instruction-exact" && exists ? candidate : null;
    values.push({ kind: "literal-array", rawEntityKey,
      evidence: rawEntityKey === null ? "abckit-getter" : "abckit-getter+raw-origin" });
  }
  if (source.payload.className !== null) {
    const candidate = reference("type");
    const exists = rawSnapshot.entities.some((item) => item.entityKey === candidate && item.kind === "class");
    const rawEntityKey = origin.precision === "instruction-exact" && exists ? candidate : null;
    values.push({ kind: "class", rawEntityKey, displayName: source.payload.className,
      evidence: rawEntityKey === null ? "abckit-getter" : "abckit-getter+raw-origin" });
  } else if (origin.precision === "instruction-exact") {
    const candidate = reference("type");
    const rawClass = rawSnapshot.entities.find((item) => item.entityKey === candidate && item.kind === "class");
    if (rawClass !== undefined) {
      values.push({ kind: "class", rawEntityKey: rawClass.entityKey!, displayName: rawClass.displayName,
        evidence: "raw-origin" });
    }
  }
  if (source.payload.constantBitsHex !== null) {
    values.push({ kind: "constant-bits", typeId: source.typeId, bitsHex: source.payload.constantBitsHex,
      evidence: "abckit-getter" });
  }
  const unbound = values.some((value) => "rawEntityKey" in value && value.rawEntityKey === null);
  const unsupportedConstant = source.opcodeName === "CONSTANT" && source.payload.constantBitsHex === null;
  return { status: unbound || unsupportedConstant ? "partial" : values.length === 0 ? "none" : "complete",
    values, unavailableReason: unbound
      ? "An AbcKit payload was read, but no unique matching raw operand was proven at this node's exact PC."
      : unsupportedConstant ? `Constant type ${source.typeId} has no applicable locked getter.` : null };
}

function createNodeOrigin(bytecodePc: string | null, opcodeName: string, binding: GraphFunctionBinding,
                          rawInstructions: readonly RawSnapshotInstruction[],
                          rawByPc: ReadonlyMap<string, RawSnapshotInstruction>,
                          pcUseCounts: ReadonlyMap<string, number>): GraphNodeOrigin {
  if (binding.status !== "bound") {
    return { precision: "function", rawFunctionEntityKey: null, rawPc: null,
      rawInstructionKeys: [], rawPcRanges: [], transform: isSyntheticOpcode(opcodeName) ? "synthetic" : "unknown",
      evidence: "none", reason: "The graph function is not uniquely bound to a raw method." };
  }
  if (bytecodePc === null) {
    return { precision: "function", rawFunctionEntityKey: binding.rawFunctionEntityKey, rawPc: null,
      rawInstructionKeys: [], rawPcRanges: [], transform: isSyntheticOpcode(opcodeName) ? "synthetic" : "unknown",
      evidence: "function-binding",
      reason: isSyntheticOpcode(opcodeName)
        ? "This compiler-generated node has no backend bytecode PC."
        : "The pinned backend reports no bytecode PC for this node." };
  }
  const exact = rawByPc.get(bytecodePc);
  const containing = exact ?? rawInstructions.find((instruction) => {
    const pc = BigInt(bytecodePc);
    const start = BigInt(instruction.pc);
    return pc >= start && pc < start + BigInt(instruction.size);
  });
  if (containing === undefined) {
    return { precision: "function", rawFunctionEntityKey: binding.rawFunctionEntityKey, rawPc: bytecodePc,
      rawInstructionKeys: [], rawPcRanges: [], transform: isSyntheticOpcode(opcodeName) ? "synthetic" : "unknown",
      evidence: "pinned-backend-pc",
      reason: "The backend PC is outside the decoded raw instruction ranges; exact origin was not asserted." };
  }
  const range = { startPc: containing.pc,
    endPcExclusive: (BigInt(containing.pc) + BigInt(containing.size)).toString() };
  if (exact !== undefined && !isSyntheticOpcode(opcodeName)) {
    return { precision: "instruction-exact", rawFunctionEntityKey: binding.rawFunctionEntityKey, rawPc: bytecodePc,
      rawInstructionKeys: [exact.instructionKey], rawPcRanges: [range],
      transform: (pcUseCounts.get(bytecodePc) ?? 0) > 1 ? "expanded" : "lowered",
      evidence: "pinned-backend-pc",
      reason: "The pinned backend PC exactly matches a decoded raw instruction start." };
  }
  return { precision: "region", rawFunctionEntityKey: binding.rawFunctionEntityKey, rawPc: bytecodePc,
    rawInstructionKeys: [containing.instructionKey], rawPcRanges: [range],
    transform: isSyntheticOpcode(opcodeName) ? "synthetic" : "unknown", evidence: "pinned-backend-pc",
    reason: exact === undefined
      ? "The backend PC falls within this raw instruction, but does not identify its start."
      : "The compiler-generated node is anchored at this raw instruction without claiming instruction identity." };
}

function isSyntheticOpcode(opcodeName: string): boolean {
  return opcodeName === "PARAMETER" || opcodeName === "CONSTANT" || opcodeName === "PHI" ||
    opcodeName === "CATCHPHI";
}

function computeCoverage(functions: readonly GraphSnapshotFunction[]): GraphCoverage {
  const nodes = functions.flatMap((item) => item.basicBlocks.flatMap((block) => block.instructions));
  const decoded = functions.filter((item) => item.graphStatus === "decoded").length;
  const bound = functions.filter((item) => item.binding.status === "bound").length;
  return { declaredFunctions: functions.length, enumeratedFunctions: functions.length,
    decodedFunctions: decoded, partialFunctions: functions.filter((item) => item.graphStatus === "partial").length,
    failedFunctions: functions.filter((item) => item.graphStatus === "failed").length,
    boundFunctions: bound,
    ambiguousFunctions: functions.filter((item) => item.binding.status === "ambiguous").length,
    unboundFunctions: functions.filter((item) => item.binding.status === "unbound").length,
    blocks: functions.reduce((count, item) => count + item.basicBlocks.length, 0),
    edges: functions.reduce((count, item) => count + item.edges.length, 0), nodes: nodes.length,
    typedNodes: nodes.filter((item) => item.typeId >= 0).length,
    nodesWithUsers: nodes.length,
    nodesWithInstructionOrigin: nodes.filter((item) => item.origin.precision === "instruction-exact").length,
    nodesWithPayload: nodes.filter((item) => item.payload.values.length > 0).length,
    nodesWithBoundEntityPayload: nodes.filter((item) => item.payload.values.some(
      (value) => "rawEntityKey" in value && value.rawEntityKey !== null)).length,
    constantNodesWithBits: nodes.filter((item) => item.payload.values.some(
      (value) => value.kind === "constant-bits")).length,
    phiNodes: nodes.filter((item) => item.opcodeName === "PHI" || item.opcodeName === "CATCHPHI").length,
    phiInputs: nodes.reduce((count, item) => count + item.phiInputs.length, 0),
    boundPhiInputs: nodes.reduce((count, item) => count + item.phiInputs.filter(
      (input) => input.status === "bound").length, 0),
    complete: decoded === functions.length && bound === functions.length,
  };
}

export function validateGraphSnapshot(snapshot: GraphSnapshotV1, rawSnapshot?: RawSnapshotV1): readonly string[] {
  const errors: string[] = [];
  if (snapshot.schemaVersion !== 1 || snapshot.kind !== "graph-snapshot" ||
      snapshot.canonicalization !== "canonical-json-v1") errors.push("snapshot envelope is invalid");
  const { snapshotId: _snapshotId, ...unsigned } = snapshot;
  if (snapshot.snapshotId !== hashCanonical(unsigned)) errors.push("snapshotId does not match canonical snapshot content");
  if (!snapshot.functions.every((item, index) => index === 0 ||
      compareText(snapshot.functions[index - 1]!.functionGraphKey, item.functionGraphKey) <= 0)) {
    errors.push("functions are not stably sorted");
  }
  const keys = snapshot.functions.flatMap((item) => [item.functionGraphKey,
    ...item.basicBlocks.map((block) => block.blockKey),
    ...item.basicBlocks.flatMap((block) => block.instructions.map((node) => node.nodeKey)),
    ...item.edges.map((edge) => edge.edgeKey)]);
  if (new Set(keys).size !== keys.length) errors.push("graph keys are not unique");
  const expected = computeCoverage(snapshot.functions);
  if (canonicalJson(expected) !== canonicalJson(snapshot.coverage)) errors.push("coverage does not match payload");
  const rawFunctions = new Map(rawSnapshot?.functions.map((item) => [item.entityKey!, item]) ?? []);
  for (const item of snapshot.functions) {
    if (item.binding.status === "bound" && (item.binding.rawFunctionEntityKey === null ||
        item.functionGraphKey !== item.binding.rawFunctionEntityKey)) errors.push("bound function key differs from raw entity key");
    const nodeIds = new Set(item.basicBlocks.flatMap((block) => block.instructions.map((node) => node.id)));
    const blockKeys = new Set(item.basicBlocks.map((block) => block.blockKey));
    const blockByNodeId = new Map(item.basicBlocks.flatMap((block) =>
      block.instructions.map((node) => [node.id, block] as const)));
    const edgesByKey = new Map(item.edges.map((edge) => [edge.edgeKey, edge]));
    if (item.edges.some((edge) => !blockKeys.has(edge.fromBlockKey) || !blockKeys.has(edge.toBlockKey))) {
      errors.push(`function ${item.functionGraphKey} has a dangling edge relation`);
    }
    for (const node of item.basicBlocks.flatMap((block) => block.instructions)) {
      const expectsCondition = item.isa === "dynamic" && node.opcodeName === "IF";
      if (expectsCondition !== (node.conditionCode !== null) ||
          (node.conditionCode !== null && (node.conditionCode < 1 || node.conditionCode > 12))) {
        errors.push(`node ${node.nodeKey} has an invalid dynamic IF condition code`);
      }
      if (node.inputs.some((id) => !nodeIds.has(id)) || node.users.some((id) => !nodeIds.has(id))) {
        errors.push(`function ${item.functionGraphKey} has a dangling node relation`);
      }
      if (((node.opcodeName === "PHI" || node.opcodeName === "CATCHPHI") &&
           node.phiInputs.length !== node.inputs.length) ||
          (node.opcodeName !== "PHI" && node.opcodeName !== "CATCHPHI" && node.phiInputs.length !== 0)) {
        errors.push(`node ${node.nodeKey} has inconsistent Phi input metadata`);
      }
      for (const [index, binding] of node.phiInputs.entries()) {
        if (binding.inputIndex !== index || binding.inputNodeKey !==
            `${item.functionGraphKey}:ir:${node.inputs[index]}`) {
          errors.push(`node ${node.nodeKey} Phi input key differs from its SSA input`);
        }
        if (binding.kind === "predecessor-edge") {
          const owner = blockByNodeId.get(node.id);
          const edge = binding.edgeKey === null ? undefined : edgesByKey.get(binding.edgeKey);
          if (binding.status === "bound" && (owner === undefined || edge === undefined ||
              binding.predecessorBlockKey !== edge.fromBlockKey || owner.blockKey !== edge.toBlockKey ||
              binding.throwableNodeKey !== null)) {
            errors.push(`node ${node.nodeKey} Phi input does not resolve to its claimed incoming edge`);
          }
        } else if (binding.status === "bound" && (binding.throwableNodeKey === null ||
            !keys.includes(binding.throwableNodeKey) || binding.predecessorBlockKey !== null ||
            binding.edgeKey !== null)) {
          errors.push(`node ${node.nodeKey} CatchPhi input does not resolve to its throwable node`);
        }
      }
      if (node.origin.precision === "instruction-exact" && (node.origin.rawPc === null ||
          node.origin.rawInstructionKeys.length !== 1 || node.origin.rawPcRanges.length !== 1 ||
          node.origin.evidence !== "pinned-backend-pc")) {
        errors.push(`node ${node.nodeKey} has an invalid instruction-exact origin`);
      }
      if (node.origin.rawFunctionEntityKey !== item.binding.rawFunctionEntityKey) {
        errors.push(`node ${node.nodeKey} origin differs from its function binding`);
      }
      if (rawSnapshot !== undefined && node.origin.precision === "instruction-exact") {
        const rawFunction = rawFunctions.get(node.origin.rawFunctionEntityKey!);
        const rawInstruction = rawFunction?.code?.decode.instructions.find(
          (instruction) => instruction.instructionKey === node.origin.rawInstructionKeys[0]);
        if (rawInstruction === undefined || rawInstruction.pc !== node.origin.rawPc) {
          errors.push(`node ${node.nodeKey} does not reference an existing raw instruction at its backend PC`);
        }
      }
      if (node.immediateBitWidths.length !== node.immediates.length ||
          node.immediateBitWidths.some((width) => ![0, 4, 8, 16, 32, 64].includes(width))) {
        errors.push(`node ${node.nodeKey} has invalid immediate bit widths`);
      }
      if ((node.payload.status === "none" && (node.payload.values.length !== 0 ||
          node.payload.unavailableReason !== null)) ||
          (node.payload.status === "complete" && node.payload.unavailableReason !== null) ||
          (node.payload.status === "partial" && node.payload.unavailableReason === null)) {
        errors.push(`node ${node.nodeKey} payload status differs from its contents`);
      }
      for (const payload of node.payload.values) {
        if (payload.kind === "constant-bits") {
          const width = payload.typeId === 7 || payload.typeId === 8 ? 8 :
            payload.typeId === 10 || payload.typeId === 11 || payload.typeId === 12 ? 16 : 0;
          if (width === 0 || payload.bitsHex.length !== width || !/^[0-9a-f]+$/.test(payload.bitsHex)) {
            errors.push(`node ${node.nodeKey} has invalid constant bits`);
          }
          continue;
        }
        if (payload.rawEntityKey !== null) {
          if ((payload.evidence !== "abckit-getter+raw-origin" && payload.evidence !== "raw-origin") ||
              node.origin.precision !== "instruction-exact") {
            errors.push(`node ${node.nodeKey} has an entity payload without exact combined evidence`);
          }
          if (rawSnapshot !== undefined) {
            const rawFunction = rawFunctions.get(node.origin.rawFunctionEntityKey!);
            const rawInstruction = rawFunction?.code?.decode.instructions.find(
              (instruction) => instruction.instructionKey === node.origin.rawInstructionKeys[0]);
            const referenced = rawInstruction?.operands.some(
              (operand) => operand.reference?.entityKey === payload.rawEntityKey) ?? false;
            const exists = rawSnapshot.entities.some((entity) => entity.entityKey === payload.rawEntityKey);
            if (!referenced || !exists) {
              errors.push(`node ${node.nodeKey} payload does not reference an existing raw operand entity`);
            }
          }
        }
      }
    }
    const ordinaryPhiNodes = item.basicBlocks.flatMap((block) => block.instructions).filter(
      (node) => node.opcodeName === "PHI");
    const ordinaryPhiInputs = ordinaryPhiNodes.flatMap((node) => node.phiInputs);
    const expectedPhiSummary = { status: ordinaryPhiNodes.length === 0 ? "not-applicable" :
      ordinaryPhiInputs.every((input) => input.status === "bound") ? "complete" : "partial",
      phiNodes: ordinaryPhiNodes.length, totalInputs: ordinaryPhiInputs.length,
      boundInputs: ordinaryPhiInputs.filter((input) => input.status === "bound").length };
    if (item.phiInputEdgeBinding.status !== expectedPhiSummary.status ||
        item.phiInputEdgeBinding.phiNodes !== expectedPhiSummary.phiNodes ||
        item.phiInputEdgeBinding.totalInputs !== expectedPhiSummary.totalInputs ||
        item.phiInputEdgeBinding.boundInputs !== expectedPhiSummary.boundInputs) {
      errors.push(`function ${item.functionGraphKey} Phi binding summary differs from node bindings`);
    }
  }
  return errors;
}

function validateProducer(producer: GraphSnapshotProducer): void {
  if (producer.profileId.length === 0 || !Number.isInteger(producer.abckitApiVersion)) {
    throw new Error("graph producer identity is invalid");
  }
  for (const value of [producer.graphWorkerBuildId, producer.manifestHash]) {
    if (!/^sha256:[0-9a-f]{64}$/.test(value)) throw new Error("graph producer hash is invalid");
  }
}

function hashFramed(values: readonly Uint8Array[]): string {
  const hash = createHash("sha256");
  for (const value of values) {
    const length = Buffer.alloc(8); length.writeBigUInt64BE(BigInt(value.length));
    hash.update(length).update(value);
  }
  return `sha256:${hash.digest("hex")}`;
}

function hashCanonical(value: unknown): string {
  return `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
