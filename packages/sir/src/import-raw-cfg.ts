import type {
  BytecodeCfgFunctionV1,
  BytecodeSemantics,
  BytecodeSemanticsCatalog,
  RawSnapshotFunction,
  RawSnapshotInstruction,
} from "@arkreverse/abckit";
import { buildBytecodeCfg, indexBytecodeSemantics } from "@arkreverse/abckit";
import { listOpcodeLoweringCapabilities } from "./lower.js";
import { canonicalHash, compareText } from "./canonical.js";
import type {
  ImportedBlock,
  ImportedEdge,
  ImportedFunction,
  ImportedGraphV1,
  ImportedNode,
  ImportedPhiInput,
  SirOriginSet,
  SirPayload,
} from "./model.js";
import { validateImportedGraph } from "./validate.js";

export interface RawCfgFunctionContext {
  readonly artifactId: string;
  readonly profileId: string;
  readonly moduleName: string;
  readonly role?: ImportedFunction["role"];
  readonly stringsByEntityId?: ReadonlyMap<string, { readonly entityKey?: string; readonly displayText: string }>;
  readonly functionNamesByEntityId?: ReadonlyMap<string, string>;
  readonly classNamesByEntityId?: ReadonlyMap<string, string>;
}

export interface RawCfgImportContext extends RawCfgFunctionContext {
  readonly rawSnapshotId: string;
  readonly bytecodeCfgSnapshotId: string;
}

const reviewedThrowingOpcodes = new WeakMap<BytecodeSemanticsCatalog, ReadonlySet<number>>();

type Location = "acc" | `r:${number}`;
type MutableNode = Omit<ImportedNode, "inputNodeIds" | "userNodeIds" | "phiInputs"> & {
  inputNodeIds: string[];
  userNodeIds: string[];
  phiInputs: ImportedPhiInput[];
};

interface RawEdge extends ImportedEdge {
  readonly rawKind: "fallthrough" | "branch" | "exception";
  readonly sourceInstructionKey: string;
}

/**
 * Reconstructs accumulator/register definition-use relations directly from one Raw function and its Raw CFG.
 * The output uses the same self-owned ImportedGraph contract as the legacy AbcKit graph adapter.
 */
export function importRawCfgFunction(
  method: RawSnapshotFunction,
  cfg: BytecodeCfgFunctionV1,
  catalog: BytecodeSemanticsCatalog,
  context: RawCfgImportContext,
): ImportedGraphV1 {
  const graph = buildRawCfgGraphData(method, cfg, catalog, context, canonicalHash);
  return finishGraph(graph, context);
}

export function buildRawCfgGraphData(
  method: RawSnapshotFunction,
  cfg: BytecodeCfgFunctionV1,
  catalog: BytecodeSemanticsCatalog,
  context: RawCfgFunctionContext,
  identifyOrigin: (origin: Omit<SirOriginSet, "originSetId">, ordinal: number) => string,
): Pick<ImportedGraphV1, "functions" | "originSets"> {
  if (method.entityKey === undefined || method.entityKey !== cfg.functionEntityKey || method.entityId !== cfg.functionEntityId) {
    throw new Error("Raw function and bytecode CFG identities differ");
  }
  if (catalog.profileId !== context.profileId) throw new Error("Raw CFG import profile differs from the semantics catalog");

  const originSets = new Map<string, SirOriginSet>();
  const addOrigin = (unsigned: Omit<SirOriginSet, "originSetId">): string => {
    const originSetId = identifyOrigin(unsigned, originSets.size);
    originSets.set(originSetId, { originSetId, ...unsigned });
    return originSetId;
  };
  const syntheticOrigin = (reason: string, block?: { startPc: string; endPcExclusive: string }): string => addOrigin({
    artifactId: context.artifactId,
    functionEntityKey: method.entityKey!,
    instructionEntityKeys: [],
    pcRanges: block === undefined ? [] : [{ startPc: block.startPc, endPcExclusive: block.endPcExclusive }],
    precision: block === undefined ? "function" : "region",
    pass: "import-raw-cfg-v1",
    parentOriginSetIds: [],
    transform: "synthetic",
    reason,
  });

  if (method.code === null) {
    const fn: ImportedFunction = {
      functionId: method.entityKey,
      rawFunctionEntityKey: method.entityKey,
      moduleName: context.moduleName,
      name: method.name,
      role: context.role ?? "method",
      target: "dynamic",
      importStatus: cfg.status === "absent" ? "complete" : "partial",
      entryBlockId: null,
      endBlockId: null,
      parameterNodeIds: [],
      blocks: [],
      edges: [],
      nodes: [],
    };
    return { functions: [fn], originSets: [] };
  }
  if (cfg.status === "absent" || cfg.status === "failed") {
    throw new Error(`Cannot import ${cfg.status} CFG for function ${method.entityId} with a code body`);
  }

  // ISA exception tags omit indirect user-code exceptions on calls, property access and coercions.
  // Refine only the transient recovery CFG using reviewed effects; keep input Raw/CFG untouched.
  if (cfg.status === "complete" && method.code.decode.status === "complete" && method.exceptions.length > 0) {
    let throwing = reviewedThrowingOpcodes.get(catalog);
    if (throwing === undefined) {
      throwing = new Set(listOpcodeLoweringCapabilities(catalog)
        .filter(capability => capability.status === "lowered" && capability.effects.mayThrow &&
          // Await becomes a JS await (and can reject here); the remaining protocol
          // instructions are handled together by the existing async recovery rule.
          (capability.kind === "Async.AwaitUncaught" || !/^(?:Async|Generator)\./.test(capability.kind)))
        .map(capability => capability.opcode));
      reviewedThrowingOpcodes.set(catalog, throwing);
    }
    const implicitRejections = implicitAsyncRejectionHandlerPcs(method, catalog);
    const additional = new Set(method.code.decode.instructions.filter(instruction => {
      if (instruction.mayThrow || !throwing.has(instruction.opcode.value)) return false;
      const pc = BigInt(instruction.pc);
      const first = method.exceptions.find(entry => BigInt(entry.protected.startPc) <= pc &&
        pc < BigInt(entry.protected.endPc) && entry.catches.length > 0)?.catches[0];
      // The emitted async function already propagates uncaught exceptions as rejection.
      // Do not split every call merely to reproduce this proven compiler wrapper.
      return first !== undefined && !(first.typeIndex === "4294967295" && first.catchTypeEntityId === null &&
        implicitRejections.has(first.handler.startPc));
    }).map(instruction => instruction.instructionKey));
    if (additional.size > 0) {
      cfg = buildBytecodeCfg({ ...method, code: { ...method.code, decode: { ...method.code.decode,
        instructions: method.code.decode.instructions.map(instruction => additional.has(instruction.instructionKey)
          ? { ...instruction, mayThrow: true } : instruction) } } });
    }
  }
  const semanticsByOpcode = indexBytecodeSemantics(catalog);
  const instructionByKey = new Map(method.code.decode.instructions.map((instruction) =>
    [instruction.instructionKey, instruction] as const));
  const blockByKey = new Map(cfg.blocks.map((block) => [block.blockKey, block] as const));
  for (const block of cfg.blocks) {
    if (block.instructionKeys.some((key) => !instructionByKey.has(key))) {
      throw new Error(`CFG block ${block.blockKey} contains an instruction absent from Raw`);
    }
  }

  const edgeOrderByBlock = new Map<string, number>();
  // Raw CFG remains a lossless potential-edge view. Recovery follows the locked
  // dynamic runtime's Method::FindCatchBlock: first containing table entry,
  // then its first catch. Only complete, catch-all, non-crossing ranges qualify.
  const effectiveEdges = effectiveExceptionDispatch(method, cfg);
  const throwSites = new Set(effectiveEdges.filter(edge => edge.kind === "exception").map(edge => edge.sourceInstructionKey));
  const rawEdges: RawEdge[] = effectiveEdges.map((edge) => {
    const successorIndex = edgeOrderByBlock.get(edge.fromBlockKey) ?? 0;
    edgeOrderByBlock.set(edge.fromBlockKey, successorIndex + 1);
    const source = instructionByKey.get(edge.sourceInstructionKey);
    const conditionalKind = rawConditionalEdgeKind(source, edge.kind);
    return {
      edgeId: edge.edgeKey,
      fromBlockId: edge.fromBlockKey,
      toBlockId: edge.toBlockKey,
      successorIndex,
      kind: conditionalKind ?? (edge.kind === "fallthrough" ? "fallthrough"
        : edge.kind === "exception" ? "exception" : "unknown"),
      evidence: edge.kind === "fallthrough" ? "raw-cfg-fallthrough"
        : edge.kind === "exception" ? "raw-exception-table" : "raw-cfg-branch",
      rawKind: edge.kind,
      sourceInstructionKey: edge.sourceInstructionKey,
    };
  });
  const incoming = groupEdges(rawEdges, (edge) => edge.toBlockId);
  const outgoing = groupEdges(rawEdges, (edge) => edge.fromBlockId);
  for (const values of incoming.values()) values.sort((a, b) => compareText(a.edgeId, b.edgeId));
  for (const values of outgoing.values()) values.sort((a, b) => a.successorIndex - b.successorIndex || compareText(a.edgeId, b.edgeId));

  const rpo = reversePostOrder(cfg.blocks.map((block) => block.blockKey), cfg.entryBlockKey, outgoing);
  const rpoIndex = new Map(rpo.map((key, index) => [key, index]));
  const nodes = new Map<string, MutableNode>();
  const instructionNodeIds = new Map<string, string>();
  const prefixNodeIds = new Map<string, string[]>();
  let syntheticBackendId = -1;

  for (const instruction of method.code.decode.instructions) {
    const semantics = semanticsByOpcode.get(instruction.opcode.value);
    if (semantics === undefined || semantics.opcodeName !== instruction.opcode.name) {
      throw new Error(`Instruction ${instruction.instructionKey} is absent from the locked semantics catalog`);
    }
    const nodeId = instruction.instructionKey;
    instructionNodeIds.set(instruction.instructionKey, nodeId);
    const originSetId = addOrigin({
      artifactId: context.artifactId,
      functionEntityKey: method.entityKey,
      instructionEntityKeys: [instruction.instructionKey],
      pcRanges: [{ startPc: instruction.pc, endPcExclusive: (BigInt(instruction.pc) + BigInt(instruction.size)).toString() }],
      precision: "instruction_exact",
      pass: "import-raw-cfg-v1",
      parentOriginSetIds: [],
      transform: "lowered",
      reason: "Direct Raw instruction origin.",
    });
    const normalized = graphOpcode(semantics.mnemonic);
    nodes.set(nodeId, {
      nodeId,
      backendId: Number(instruction.pc),
      opcode: { isa: "dynamic", value: instruction.opcode.value, name: normalized.name },
      conditionCode: normalized.conditionCode,
      typeId: -1,
      inputNodeIds: [],
      userNodeIds: [],
      immediates: instruction.operands.filter((operand) => operand.kind === "immediate").map((operand, index) => ({
        index,
        value: operand.signedValue ?? operand.value,
        bitWidth: operand.bitWidth,
      })),
      payload: payloadFor(instruction, context),
      phiInputs: [],
      originSetId,
    });
  }

  const definitions = new Map<string, Map<Location, string>>();
  const incompletePhis = new Map<string, Map<Location, string>>();
  const sealed = new Set<string>();
  const processed = new Set<string>();
  const preWrite = new Map<string, Map<Location, string>>();
  const parameterNodeIds: string[] = [];
  const entryBlockId = cfg.entryBlockKey;

  const addPrefixNode = (blockId: string, node: MutableNode): string => {
    nodes.set(node.nodeId, node);
    const list = prefixNodeIds.get(blockId);
    if (list === undefined) prefixNodeIds.set(blockId, [node.nodeId]);
    else list.push(node.nodeId);
    return node.nodeId;
  };

  const initial = (location: Location): string => {
    const nodeId = `${method.entityKey}@initial:${location}`;
    if (nodes.has(nodeId)) return nodeId;
    if (entryBlockId === null) throw new Error(`Function ${method.entityId} has no entry block for initial state`);
    const register = location === "acc" ? null : Number(location.slice(2));
    const isParameter = register !== null && register >= method.code!.numVregs &&
      register < method.code!.numVregs + method.code!.numArgs;
    const node = addPrefixNode(entryBlockId, {
      nodeId,
      backendId: syntheticBackendId--,
      opcode: { isa: "dynamic", value: -1, name: isParameter ? "PARAMETER" : "LDUNDEFINED" },
      conditionCode: null,
      typeId: -1,
      inputNodeIds: [],
      userNodeIds: [],
      immediates: [],
      payload: { status: "none", values: [], unavailableReason: null },
      phiInputs: [],
      originSetId: syntheticOrigin(isParameter
        ? `Function argument register ${register}.`
        : location === "acc" ? "Initial accumulator value." : `Initial local register ${register}.`),
    });
    if (isParameter) parameterNodeIds.push(node);
    return node;
  };

  const createPhi = (blockId: string, location: Location): string => {
    const existing = definitions.get(blockId)?.get(location);
    if (existing !== undefined) return existing;
    const block = blockByKey.get(blockId)!;
    const predecessors = incoming.get(blockId) ?? [];
    const catchPhi = location === "acc" && predecessors.some((edge) => edge.rawKind === "exception");
    const nodeId = `${blockId}@${catchPhi ? "catchphi" : "phi"}:${location}`;
    addPrefixNode(blockId, {
      nodeId,
      backendId: syntheticBackendId--,
      opcode: { isa: "dynamic", value: -1, name: catchPhi ? "CATCHPHI" : "PHI" },
      conditionCode: null,
      typeId: -1,
      inputNodeIds: [],
      userNodeIds: [],
      immediates: [],
      payload: { status: "none", values: [], unavailableReason: null },
      phiInputs: [],
      originSetId: syntheticOrigin(`Merged ${location} at Raw CFG block entry.`, block),
    });
    let current = definitions.get(blockId);
    if (current === undefined) { current = new Map(); definitions.set(blockId, current); }
    current.set(location, nodeId);
    return nodeId;
  };

  const readEdge = (location: Location, edge: RawEdge): string => {
    if (edge.rawKind === "exception" && location === "acc") {
      const source = instructionNodeIds.get(edge.sourceInstructionKey);
      if (source === undefined) throw new Error(`Exception edge ${edge.edgeId} has no throwable instruction`);
      return source;
    }
    if (edge.rawKind === "exception") {
      const before = preWrite.get(edge.sourceInstructionKey)?.get(location);
      if (before !== undefined) return before;
    }
    return read(location, edge.fromBlockId);
  };

  const fillPhi = (blockId: string, location: Location, nodeId: string): void => {
    const node = nodes.get(nodeId)!;
    if (node.inputNodeIds.length > 0) return;
    const predecessors = incoming.get(blockId) ?? [];
    for (const [inputIndex, edge] of predecessors.entries()) {
      const inputNodeId = readEdge(location, edge);
      const throwable = location === "acc" && edge.rawKind === "exception";
      node.inputNodeIds.push(inputNodeId);
      node.phiInputs.push({
        inputIndex,
        inputNodeId,
        kind: throwable ? "throwable" : "predecessor-edge",
        predecessorBlockId: throwable ? null : edge.fromBlockId,
        edgeId: throwable ? null : edge.edgeId,
        throwableNodeId: throwable ? inputNodeId : null,
        status: "bound",
        evidence: throwable ? "raw-exception-edge" : "raw-cfg-edge",
        reason: throwable
          ? "Raw exception-table edge binds this handler accumulator input to the throwable instruction."
          : "Raw CFG edge binds this register/accumulator input to its predecessor definition.",
      });
    }
  };

  function read(location: Location, blockId: string): string {
    const known = definitions.get(blockId)?.get(location);
    if (known !== undefined) return known;
    const predecessors = incoming.get(blockId) ?? [];
    if (predecessors.length === 0) {
      const value = initial(location);
      let current = definitions.get(blockId);
      if (current === undefined) { current = new Map(); definitions.set(blockId, current); }
      current.set(location, value);
      return value;
    }
    // A handler accumulator contains the thrown value, not the result normally produced by the
    // protected instruction. Keep an explicit CatchPhi even for a single exception predecessor.
    if (sealed.has(blockId) && predecessors.length === 1 &&
        !(location === "acc" && predecessors[0]!.rawKind === "exception")) {
      const value = readEdge(location, predecessors[0]!);
      let current = definitions.get(blockId);
      if (current === undefined) { current = new Map(); definitions.set(blockId, current); }
      current.set(location, value);
      return value;
    }
    const phi = createPhi(blockId, location);
    if (sealed.has(blockId)) fillPhi(blockId, location, phi);
    else {
      let pending = incompletePhis.get(blockId);
      if (pending === undefined) { pending = new Map(); incompletePhis.set(blockId, pending); }
      pending.set(location, phi);
    }
    return phi;
  }

  const write = (location: Location, blockId: string, value: string): void => {
    let current = definitions.get(blockId);
    if (current === undefined) { current = new Map(); definitions.set(blockId, current); }
    current.set(location, value);
  };

  const seal = (blockId: string): void => {
    if (sealed.has(blockId)) return;
    sealed.add(blockId);
    for (const [location, phi] of incompletePhis.get(blockId) ?? []) fillPhi(blockId, location, phi);
    incompletePhis.delete(blockId);
  };

  // Function parameters are part of the function contract even when bytecode never reads them.
  for (let index = 0; index < method.code.numArgs; ++index) initial(`r:${method.code.numVregs + index}`);

  for (const blockId of rpo) {
    const predecessors = incoming.get(blockId) ?? [];
    if (predecessors.every((edge) => processed.has(edge.fromBlockId))) seal(blockId);
    const block = blockByKey.get(blockId)!;
    // The handler receives the thrown value even if it never reads the accumulator.
    // Recovery needs this binding to route the edge without reusing the throw site's result.
    if (predecessors.some(edge => edge.rawKind === "exception")) read("acc", blockId);
    for (const instructionKey of block.instructionKeys) {
      const instruction = instructionByKey.get(instructionKey)!;
      const semantics = semanticsByOpcode.get(instruction.opcode.value)!;
      const node = nodes.get(instructionKey)!;
      const reads = registerReadLocations(instruction, semantics, method.code.numVregs + method.code.numArgs);
      if (semantics.mnemonic.replace(/^wide\./, "") === "copyrestargs") {
        // Declared user slots may have been overwritten before this instruction.
        // Extra actual arguments are outside the addressable register range and
        // remain in the invocation snapshot. Keep the declared part in SSA.
        const restIndex = Number(instruction.operands.find(operand => operand.kind === "immediate")?.value);
        if (!Number.isSafeInteger(restIndex) || restIndex < 0 || method.code.numArgs < 3)
          throw new Error(`Rest-argument instruction ${instructionKey} has no reviewed dynamic frame layout`);
        for (let index = restIndex; index < method.code.numArgs - 3; index++)
          reads.push(`r:${method.code.numVregs + 3 + index}`);
      }
      if (semantics.accumulator.reads) reads.push("acc");
      node.inputNodeIds.push(...orderReadLocations(node.opcode.name, reads).map((location) => read(location, blockId)));

      const writes = writeLocations(instruction, semantics);
      if (writes.length > 1) throw new Error(`Instruction ${instructionKey} writes more than one SSA location`);
      if (writes.length === 1) {
        const location = writes[0]!;
        // On exception the accumulator is the throwable, never its pre-write value.
        if (location !== "acc" && throwSites.has(instructionKey))
          preWrite.set(instructionKey, new Map([[location, read(location, blockId)]]));
        write(location, blockId, node.nodeId);
      }
    }
    processed.add(blockId);
  }
  for (const blockId of rpo) seal(blockId);

  for (const node of nodes.values()) {
    for (const input of new Set(node.inputNodeIds)) nodes.get(input)?.userNodeIds.push(node.nodeId);
  }
  for (const node of nodes.values()) node.userNodeIds.sort(compareText);

  const endBlocks = cfg.blocks.filter((block) => (outgoing.get(block.blockKey) ?? []).length === 0);
  const blocks: ImportedBlock[] = cfg.blocks
    .map((block) => {
      const blockIncoming = incoming.get(block.blockKey) ?? [];
      const blockOutgoing = outgoing.get(block.blockKey) ?? [];
      const prefixes = prefixNodeIds.get(block.blockKey) ?? [];
      const tryBody = blockOutgoing.some((edge) => edge.rawKind === "exception");
      const catchBegin = blockIncoming.some((edge) => edge.rawKind === "exception");
      return {
        blockId: block.blockKey,
        backendId: Number(block.startPc),
        rpoIndex: rpoIndex.get(block.blockKey)!,
        immediateDominatorBlockId: null,
        flags: {
          start: block.blockKey === cfg.entryBlockKey,
          end: blockOutgoing.length === 0,
          loopHead: blockIncoming.some((edge) => (rpoIndex.get(edge.fromBlockId) ?? -1) >= (rpoIndex.get(block.blockKey) ?? 0)),
          loopPreheader: false,
          tryBegin: tryBody && !blockIncoming.some((edge) =>
            (outgoing.get(edge.fromBlockId) ?? []).some((candidate) => candidate.rawKind === "exception")),
          tryBody,
          tryEnd: tryBody && blockOutgoing.some((edge) => edge.rawKind !== "exception" &&
            !(outgoing.get(edge.toBlockId) ?? []).some((candidate) => candidate.rawKind === "exception")),
          catchBegin,
          catchBody: catchBegin,
        },
        predecessorEdgeIds: blockIncoming.map((edge) => edge.edgeId),
        successorEdgeIds: blockOutgoing.map((edge) => edge.edgeId),
        nodeIds: [...prefixes, ...block.instructionKeys],
      };
    })
    .sort((a, b) => a.rpoIndex - b.rpoIndex || compareText(a.blockId, b.blockId));

  const fn: ImportedFunction = {
    functionId: method.entityKey,
    rawFunctionEntityKey: method.entityKey,
    moduleName: context.moduleName,
    name: method.name,
    role: context.role ?? "method",
    target: "dynamic",
    importStatus: cfg.status === "complete" && method.code.decode.status === "complete" ? "complete" : "partial",
    entryBlockId: cfg.entryBlockKey,
    endBlockId: endBlocks.length === 1 ? endBlocks[0]!.blockKey : null,
    parameterNodeIds: parameterNodeIds.sort((a, b) => registerFromInitial(a) - registerFromInitial(b)),
    exceptionRegions: method.exceptions.filter(region=>region.protected.endPc!==null&&
      BigInt(region.protected.endPc)>BigInt(region.protected.startPc)).flatMap(region => region.catches.map(handler => ({
      startPc: region.protected.startPc,
      endPcExclusive: region.protected.endPc!,
      entryBlockId: cfg.blocks.find(block => block.startPc === region.protected.startPc)?.blockKey ?? null,
      protectedBlockIds: cfg.blocks.filter(block => Number(block.startPc) >= Number(region.protected.startPc) &&
        Number(block.endPcExclusive) <= Number(region.protected.endPc)).map(block => block.blockKey).sort(compareText),
      handlerBlockId: cfg.blocks.find(block => block.startPc === handler.handler.startPc)?.blockKey ?? null,
      catchAll: handler.catchTypeEntityId === null && handler.typeIndex === "4294967295",
    }))),
    blocks,
    edges: rawEdges.map(({ rawKind: _rawKind, sourceInstructionKey: _source, ...edge }) => edge)
      .sort((a, b) => compareText(a.edgeId, b.edgeId)),
    nodes: [...nodes.values()].sort((a, b) => compareText(a.nodeId, b.nodeId)),
  };
  return { functions: [fn], originSets: [...originSets.values()].sort((a, b) => compareText(a.originSetId, b.originSetId)) };
}

function finishGraph(graph: Pick<ImportedGraphV1, "functions" | "originSets">,
                     context: RawCfgImportContext): ImportedGraphV1 {
  const status = graph.functions.every((item) => item.importStatus === "complete") ? "complete" as const : "partial" as const;
  const unsigned = {
    schemaVersion: 1 as const,
    kind: "imported-graph" as const,
    canonicalization: "canonical-json-v1" as const,
    artifactId: context.artifactId,
    sourceKind: "raw-bytecode-cfg" as const,
    sourceGraphSnapshotId: null,
    sourceBytecodeCfgSnapshotId: context.bytecodeCfgSnapshotId,
    sourceRawSnapshotId: context.rawSnapshotId,
    profileId: context.profileId,
    status,
    ...graph,
  };
  const result: ImportedGraphV1 = { ...unsigned, importedGraphId: canonicalHash(unsigned) };
  const errors = validateImportedGraph(result);
  if (errors.length > 0) throw new Error(`Raw CFG import invariant failure: ${errors.join("; ")}`);
  return result;
}

function groupEdges(edges: readonly RawEdge[], key: (edge: RawEdge) => string): Map<string, RawEdge[]> {
  const result = new Map<string, RawEdge[]>();
  for (const edge of edges) {
    const id = key(edge);
    const values = result.get(id);
    if (values === undefined) result.set(id, [edge]);
    else values.push(edge);
  }
  return result;
}

/** Exact compiler rejection wrapper, including proof that its generator register is never overwritten. */
function implicitAsyncRejectionHandlerPcs(method: RawSnapshotFunction, catalog: BytecodeSemanticsCatalog): ReadonlySet<string> {
  const instructions = method.code?.decode.instructions ?? [];
  const enters = instructions.filter(instruction => instruction.opcode.name === "ASYNCFUNCTIONENTER");
  if (enters.length !== 1) return new Set();
  const store = instructions[instructions.indexOf(enters[0]!) + 1];
  if (store?.opcode.name !== "STA_V8") return new Set();
  const register = store.operands.find(operand => operand.kind === "vreg")?.value;
  if (register === undefined || Number(register) >= method.code!.numVregs) return new Set();
  const semantics = indexBytecodeSemantics(catalog);
  if (instructions.some(instruction => instruction !== store &&
    writeLocations(instruction, semantics.get(instruction.opcode.value)!).includes(`r:${Number(register)}`))) return new Set();
  const result = new Set<string>();
  for (const entry of method.exceptions) for (const handler of entry.catches) {
    const start = instructions.findIndex(instruction => instruction.pc === handler.handler.startPc);
    if (start < 0) continue;
    const [save, load, reject, returned] = instructions.slice(start, start + 4);
    if (save?.opcode.name !== "STA_V8" || load?.opcode.name !== "LDA_V8" ||
      reject?.opcode.name !== "ASYNCFUNCTIONREJECT_V8" || returned?.opcode.name !== "RETURN") continue;
    if (save.operands[0]?.value !== load.operands[0]?.value || reject.operands[0]?.value !== register) continue;
    result.add(handler.handler.startPc);
  }
  return result;
}

function effectiveExceptionDispatch(method: RawSnapshotFunction, cfg: BytecodeCfgFunctionV1): BytecodeCfgFunctionV1["edges"] {
  if (cfg.status !== "complete" || method.code?.decode.status !== "complete") return cfg.edges;
  const instructions = new Map(method.code.decode.instructions.map(instruction => [instruction.instructionKey, instruction]));
  const groups = new Map<string, BytecodeCfgFunctionV1["edges"][number][]>();
  for (const edge of cfg.edges.filter(edge => edge.kind === "exception")) {
    const group = groups.get(edge.sourceInstructionKey) ?? []; group.push(edge); groups.set(edge.sourceInstructionKey, group);
  }
  const suppressed = new Set<string>();
  for (const [key, edges] of groups) {
    if (edges.length < 2) continue;
    const instruction = instructions.get(key); if (instruction === undefined) continue;
    const pc = BigInt(instruction.pc);
    const covering = method.exceptions.map((entry, index) => ({ entry, index,
      start: BigInt(entry.protected.startPc), end: BigInt(entry.protected.endPc) }))
      .filter(range => range.start <= pc && pc < range.end && range.entry.catches.length > 0);
    if (covering.length === 0 || covering.some(range => range.entry.catches.some(handler =>
      handler.typeIndex !== "4294967295" || handler.catchTypeEntityId !== null))) continue;
    if (covering.some(left => covering.some(right =>
      left.start < right.start && right.start < left.end && left.end < right.end))) continue;
    const first = covering[0]!;
    const selected = edges.find(edge => edge.tryIndex === first.index && edge.catchIndex === 0 &&
      edge.toBlockKey === cfg.blocks.find(block => block.startPc === first.entry.catches[0]!.handler.startPc)?.blockKey);
    if (selected === undefined) continue;
    for (const edge of edges) if (edge.edgeKey !== selected.edgeKey) suppressed.add(edge.edgeKey);
  }
  return cfg.edges.filter(edge => !suppressed.has(edge.edgeKey));
}

function reversePostOrder(blockIds: readonly string[], entry: string | null,
                          outgoing: ReadonlyMap<string, readonly RawEdge[]>): readonly string[] {
  const visited = new Set<string>();
  const postorder: string[] = [];
  const visit = (start: string): void => {
    const stack: { id: string; next: number; successors: readonly RawEdge[] }[] = [];
    if (visited.has(start)) return;
    visited.add(start);
    stack.push({ id: start, next: 0, successors: outgoing.get(start) ?? [] });
    while (stack.length > 0) {
      const top = stack.at(-1)!;
      if (top.next < top.successors.length) {
        const target = top.successors[top.next++]!.toBlockId;
        if (!visited.has(target)) {
          visited.add(target);
          stack.push({ id: target, next: 0, successors: outgoing.get(target) ?? [] });
        }
      } else {
        postorder.push(top.id);
        stack.pop();
      }
    }
  };
  if (entry !== null) visit(entry);
  for (const id of blockIds) visit(id);
  return postorder.reverse();
}

function registerReadLocations(instruction: RawSnapshotInstruction, semantics: BytecodeSemantics,
                               registerLimit: number): Location[] {
  const registerOperands = semantics.operands.filter((operand) => operand.kind === "register" && operand.reads);
  const explicit = registerOperands.map((operand) => {
    const raw = instruction.operands.find((candidate) => candidate.kind === "vreg" && candidate.index === operand.encodedIndex);
    if (raw === undefined) throw new Error(`Instruction ${instruction.instructionKey} lacks register operand ${operand.encodedIndex}`);
    return `r:${Number(raw.value)}` as const;
  });
  const range0 = semantics.properties.includes("range_0");
  const range1 = semantics.properties.includes("range_1");
  if (!range0 && !range1) return explicit;
  if (range0 && range1) throw new Error(`Instruction ${instruction.instructionKey} has conflicting range properties`);
  const rangeOperand = registerOperands.at(-1);
  const countOperand = semantics.operands.filter((operand) => operand.kind === "immediate").at(-1);
  if (rangeOperand === undefined || countOperand === undefined) {
    throw new Error(`Range instruction ${instruction.instructionKey} lacks its start register or count immediate`);
  }
  const rawStart = instruction.operands.find((candidate) =>
    candidate.kind === "vreg" && candidate.index === rangeOperand.encodedIndex);
  const rawCount = instruction.operands.find((candidate) =>
    candidate.kind === "immediate" && candidate.index === countOperand.encodedIndex);
  if (rawStart === undefined || rawCount === undefined) {
    throw new Error(`Range instruction ${instruction.instructionKey} lacks encoded range operands`);
  }
  const start = Number(rawStart.value);
  const encodedCount = Number(rawCount.value);
  // OpenHarmony isa.yaml tags WIDE/DEPRECATED_CALLTHISRANGE as range_1 (v = receiver,
  // v+1..v+imm = arguments) but tags CALLTHISRANGE_IMM8_IMM8_V8 and
  // CALLTHISRANGEWITHNAME_IMM8_IMM8_ID16_V8 as range_0 even though the VM always
  // reads imm + 1 consecutive registers (receiver + imm arguments).
  const includesReceiverOutsideCount = range1 ||
    /^CALLTHISRANGE(?:WITHNAME)?(?:_|$)/.test(semantics.opcodeName);
  const count = encodedCount + (includesReceiverOutsideCount ? 1 : 0);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(count) || start < 0 || count < 0 ||
      (count > 0 && start + count > registerLimit)) {
    throw new Error(`Range instruction ${instruction.instructionKey} exceeds the function register frame`);
  }
  const expanded = Array.from({ length: count }, (_, index) => `r:${start + index}` as const);
  return [...explicit.slice(0, -1), ...expanded];
}

function writeLocations(instruction: RawSnapshotInstruction, semantics: BytecodeSemantics): Location[] {
  const result: Location[] = [];
  if (semantics.accumulator.writes) result.push("acc");
  for (const operand of semantics.operands.filter((item) => item.kind === "register" && item.writes)) {
    const raw = instruction.operands.find((candidate) => candidate.kind === "vreg" && candidate.index === operand.encodedIndex);
    if (raw === undefined) throw new Error(`Instruction ${instruction.instructionKey} lacks output register ${operand.encodedIndex}`);
    result.push(`r:${Number(raw.value)}`);
  }
  return result;
}

function orderReadLocations(opcodeName: string, locations: readonly Location[]): readonly Location[] {
  if (!locations.includes("acc")) return locations;
  const registers = locations.filter((item) => item !== "acc");
  if (/^(CALL|APPLY|NEWOBJ|SUPERCALL|ST|TRYST|DEFINECLASS|DEFINEFIELD)/.test(opcodeName)) return ["acc", ...registers];
  return [...registers, "acc"];
}

function payloadFor(instruction: RawSnapshotInstruction, context: RawCfgFunctionContext): ImportedNode["payload"] {
  const values: SirPayload[] = [];
  let incomplete = false;
  for (const operand of instruction.operands) {
    if (operand.kind !== "id" || operand.reference === undefined) continue;
    const reference = operand.reference;
    if (reference.kind === "string" && reference.entityId !== null) {
      const value = context.stringsByEntityId?.get(reference.entityId);
      if (value === undefined) { incomplete = true; continue; }
      values.push({ kind: "string", rawEntityKey: reference.entityKey ?? value.entityKey ?? null,
        displayText: value.displayText, evidence: "raw-operand" });
    } else if (reference.kind === "method" && reference.entityId !== null) {
      const name = context.functionNamesByEntityId?.get(reference.entityId);
      if (name === undefined) { incomplete = true; continue; }
      values.push({ kind: "function", rawEntityKey: reference.entityKey ?? null,
        backendRawName: name, evidence: "raw-operand" });
    } else if (reference.kind === "literal-array") {
      values.push({ kind: "literal-array", rawEntityKey: reference.entityKey ?? null, evidence: "raw-operand" });
    } else if (reference.kind === "type") {
      values.push({ kind: "class", rawEntityKey: reference.entityKey ?? null,
        displayName: reference.entityId === null ? null : context.classNamesByEntityId?.get(reference.entityId) ?? null,
        evidence: "raw-operand" });
    } else {
      incomplete = true;
    }
  }
  if (values.length > 0) return { status: incomplete ? "partial" : "complete", values,
    unavailableReason: incomplete ? "At least one Raw entity operand was not present in the shard directories." : null };
  return { status: incomplete ? "partial" : "none", values: [],
    unavailableReason: incomplete ? "Raw entity payload is unavailable in the shard directories." : null };
}

function graphOpcode(mnemonic: string): { readonly name: string; readonly conditionCode: number | null } {
  const normalized = mnemonic.replace(/^(?:wide|deprecated)\./, "").replaceAll(".", "").toUpperCase();
  if (normalized === "JEQZ") return { name: "IF", conditionCode: 1 };
  if (normalized === "JNEZ") return { name: "IF", conditionCode: 2 };
  return { name: normalized === "LDASTR" ? "LOADSTRING" : normalized, conditionCode: null };
}

function rawConditionalEdgeKind(instruction: RawSnapshotInstruction | undefined,
                                edgeKind: "fallthrough" | "branch" | "exception"):
  "true" | "false" | null {
  if (instruction === undefined || instruction.controlFlow !== "conditional") return null;
  const zeroBranch = instruction.opcode.name.startsWith("JEQZ_");
  const nonzeroBranch = instruction.opcode.name.startsWith("JNEZ_");
  if (!zeroBranch && !nonzeroBranch) return null;
  const branchTaken = edgeKind === "branch";
  if (edgeKind !== "branch" && edgeKind !== "fallthrough") return null;
  return zeroBranch === branchTaken ? "false" : "true";
}

function registerFromInitial(nodeId: string): number {
  const match = nodeId.match(/@initial:r:(\d+)$/);
  return match === null ? Number.MAX_SAFE_INTEGER : Number(match[1]);
}
