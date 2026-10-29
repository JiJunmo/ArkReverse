import type { RawSnapshotFunction, RawSnapshotInstruction } from "./raw-snapshot-model.js";
import type { BytecodeCfgBlock, BytecodeCfgDiagnostic, BytecodeCfgEdge,
  BytecodeCfgFunctionV1 } from "./bytecode-cfg-model.js";

interface MutableBlock {
  readonly blockKey: string;
  readonly startPc: bigint;
  readonly endPcExclusive: bigint;
  readonly instructions: readonly RawSnapshotInstruction[];
}

interface PendingEdge {
  readonly from: MutableBlock;
  readonly to: MutableBlock;
  readonly kind: BytecodeCfgEdge["kind"];
  readonly source: RawSnapshotInstruction;
  readonly tryIndex: number | null;
  readonly catchIndex: number | null;
  readonly catchTypeEntityId: string | null;
}

export function buildBytecodeCfg(method: RawSnapshotFunction): BytecodeCfgFunctionV1 {
  if (method.entityKey === undefined) throw new Error(`Function ${method.entityId} has no stable entity key`);
  const functionEntityKey = method.entityKey;
  if (method.code === null) return emptyCfg(method, functionEntityKey);

  const diagnostics: BytecodeCfgDiagnostic[] = [];
  const instructions = [...method.code.decode.instructions];
  const instructionByPc = new Map<string, RawSnapshotInstruction>();
  let expectedPc = 0n;
  for (const instruction of instructions) {
    const pc = decimal(instruction.pc, `instruction PC in function ${method.entityId}`);
    if (pc !== expectedPc || instruction.size <= 0 || instructionByPc.has(instruction.pc)) {
      diagnostics.push({ code: "INVALID_INSTRUCTION_STREAM",
        message: `Instruction ${instruction.instructionKey} is not part of a contiguous, unique stream.`,
        pc: instruction.pc });
    }
    instructionByPc.set(instruction.pc, instruction);
    expectedPc = pc + BigInt(instruction.size);
  }
  const decodedEnd = expectedPc;
  const totalCodeBytes = decimal(method.code.byteLength, `code size in function ${method.entityId}`);
  if (decodedEnd !== decimal(method.code.decode.decodedByteLength, `decoded size in function ${method.entityId}`)) {
    diagnostics.push({ code: "INVALID_INSTRUCTION_STREAM",
      message: "Decoded instruction sizes do not match decodedByteLength.", pc: null });
  }
  if (decodedEnd < totalCodeBytes) diagnostics.push({ code: "UNDECODED_CODE_TAIL",
    message: `The final ${totalCodeBytes - decodedEnd} code bytes were not decoded.`, pc: decodedEnd.toString() });

  const boundaries = new Set<string>();
  if (instructions.length > 0) boundaries.add(instructions[0]!.pc);
  const addInstructionBoundary = (pc: bigint, code: BytecodeCfgDiagnostic["code"], message: string): boolean => {
    if (pc === decodedEnd) { boundaries.add(pc.toString()); return true; }
    if (!instructionByPc.has(pc.toString())) {
      diagnostics.push({ code, message, pc: pc.toString() });
      return false;
    }
    boundaries.add(pc.toString());
    return true;
  };

  for (const instruction of instructions) {
    for (const targetText of instruction.targets ?? []) {
      const target = decimal(targetText, `branch target in function ${method.entityId}`);
      addInstructionBoundary(target, "INVALID_BRANCH_TARGET",
        `Instruction ${instruction.instructionKey} targets a non-instruction boundary.`);
    }
    if (instruction.controlFlow !== "fallthrough") {
      const next = decimal(instruction.pc, "instruction PC") + BigInt(instruction.size);
      if (next < decodedEnd) boundaries.add(next.toString());
    }
  }

  const validTryRanges: { readonly tryIndex: number; readonly start: bigint; readonly end: bigint;
    readonly catches: readonly { readonly catchIndex: number; readonly handlerStart: bigint;
      readonly catchTypeEntityId: string | null }[] }[] = [];
  method.exceptions.forEach((tryBlock, tryIndex) => {
    const start = decimal(tryBlock.protected.startPc, "try start");
    const end = decimal(tryBlock.protected.endPc, "try end");
    // The official compiler can emit empty protected ranges. They are valid metadata but produce no exception edge.
    const rangeValid = start <= end && end <= totalCodeBytes &&
      addInstructionBoundary(start, "INVALID_TRY_RANGE", `Try ${tryIndex} starts at a non-instruction boundary.`) &&
      addInstructionBoundary(end, "INVALID_TRY_RANGE", `Try ${tryIndex} ends at a non-instruction boundary.`);
    if (!rangeValid) {
      diagnostics.push({ code: "INVALID_TRY_RANGE", message: `Try ${tryIndex} has an invalid protected range.`,
        pc: start.toString() });
    }
    const catches: { catchIndex: number; handlerStart: bigint; catchTypeEntityId: string | null }[] = [];
    tryBlock.catches.forEach((catchBlock, catchIndex) => {
      const handlerStart = decimal(catchBlock.handler.startPc, "handler start");
      const handlerStartValid = addInstructionBoundary(handlerStart, "INVALID_HANDLER_RANGE",
        `Try ${tryIndex} catch ${catchIndex} starts at a non-instruction boundary.`);
      let handlerEndValid = true;
      if (catchBlock.handler.endPc !== null) {
        const handlerEnd = decimal(catchBlock.handler.endPc, "handler end");
        handlerEndValid = handlerStart < handlerEnd && handlerEnd <= totalCodeBytes &&
          addInstructionBoundary(handlerEnd, "INVALID_HANDLER_RANGE",
            `Try ${tryIndex} catch ${catchIndex} ends at a non-instruction boundary.`);
      }
      if (handlerStartValid && handlerEndValid) catches.push({ catchIndex, handlerStart,
        catchTypeEntityId: catchBlock.catchTypeEntityId });
      else diagnostics.push({ code: "INVALID_HANDLER_RANGE",
        message: `Try ${tryIndex} catch ${catchIndex} has an invalid handler range.`, pc: handlerStart.toString() });
    });
    if (rangeValid) validTryRanges.push({ tryIndex, start, end, catches });
  });

  // A potentially throwing instruction ends a raw block while it is protected, so the exact throw site is preserved.
  for (const instruction of instructions) {
    if (!instruction.mayThrow) continue;
    const pc = decimal(instruction.pc, "instruction PC");
    if (!validTryRanges.some((item) => item.start <= pc && pc < item.end && item.catches.length > 0)) continue;
    boundaries.add(pc.toString());
    const next = pc + BigInt(instruction.size);
    if (next <= decodedEnd) boundaries.add(next.toString());
  }

  const boundaryPcs = [...boundaries].map((value) => decimal(value, "block boundary"))
    .filter((value) => value <= decodedEnd).sort(compareBigInt);
  if (boundaryPcs.at(-1) !== decodedEnd) boundaryPcs.push(decodedEnd);
  const blocks: MutableBlock[] = [];
  let instructionIndex = 0;
  for (let index = 0; index + 1 < boundaryPcs.length; ++index) {
    const start = boundaryPcs[index]!; const end = boundaryPcs[index + 1]!;
    if (start === end || !instructionByPc.has(start.toString())) continue;
    while (instructionIndex < instructions.length &&
      decimal(instructions[instructionIndex]!.pc, "instruction PC") < start) instructionIndex += 1;
    const memberStart = instructionIndex;
    while (instructionIndex < instructions.length &&
      decimal(instructions[instructionIndex]!.pc, "instruction PC") < end) instructionIndex += 1;
    const members = instructions.slice(memberStart, instructionIndex);
    if (members.length === 0) continue;
    blocks.push({ blockKey: blockKey(functionEntityKey, start), startPc: start, endPcExclusive: end,
      instructions: members });
  }
  const blockByInstructionPc = new Map<string, MutableBlock>();
  for (const block of blocks) for (const instruction of block.instructions) {
    blockByInstructionPc.set(instruction.pc, block);
  }

  const pendingEdges: PendingEdge[] = [];
  const addEdge = (from: MutableBlock, targetPc: bigint, kind: BytecodeCfgEdge["kind"],
                   source: RawSnapshotInstruction, tryIndex: number | null = null,
                   catchIndex: number | null = null, catchTypeEntityId: string | null = null): void => {
    const to = blockByInstructionPc.get(targetPc.toString());
    if (to === undefined) {
      diagnostics.push({ code: kind === "exception" ? "INVALID_HANDLER_RANGE" : "INVALID_BRANCH_TARGET",
        message: `${kind} edge from ${source.instructionKey} has no target block.`, pc: targetPc.toString() });
      return;
    }
    pendingEdges.push({ from, to, kind, source, tryIndex, catchIndex, catchTypeEntityId });
  };

  for (const block of blocks) {
    const last = block.instructions.at(-1)!;
    const nextPc = decimal(last.pc, "instruction PC") + BigInt(last.size);
    if (last.controlFlow === "branch" || last.controlFlow === "conditional") {
      for (const target of last.targets ?? []) addEdge(block, decimal(target, "branch target"), "branch", last);
    }
    if (last.controlFlow === "fallthrough" || last.controlFlow === "conditional") {
      if (nextPc < decodedEnd) addEdge(block, nextPc, "fallthrough", last);
    }
  }
  for (const item of validTryRanges) {
    for (const instruction of instructions) {
      const pc = decimal(instruction.pc, "instruction PC");
      if (!instruction.mayThrow || pc < item.start || pc >= item.end) continue;
      const from = blockByInstructionPc.get(instruction.pc);
      if (from === undefined) continue;
      for (const handler of item.catches) addEdge(from, handler.handlerStart, "exception", instruction,
        item.tryIndex, handler.catchIndex, handler.catchTypeEntityId);
    }
  }

  pendingEdges.sort(comparePendingEdges);
  const edges = pendingEdges.map(toPublicEdge);
  const reachable = new Set<string>();
  const entry = blocks[0];
  if (entry !== undefined) {
    const queue = [entry.blockKey]; reachable.add(entry.blockKey);
    const successors = new Map<string, string[]>();
    for (const edge of edges) append(successors, edge.fromBlockKey, edge.toBlockKey);
    for (let index = 0; index < queue.length; ++index) {
      for (const target of successors.get(queue[index]!) ?? []) {
        if (reachable.has(target)) continue;
        reachable.add(target); queue.push(target);
      }
    }
  }
  const publicBlocks: BytecodeCfgBlock[] = blocks.map((block) => ({ blockKey: block.blockKey,
    startPc: block.startPc.toString(), endPcExclusive: block.endPcExclusive.toString(),
    instructionKeys: block.instructions.map((instruction) => instruction.instructionKey),
    reachable: reachable.has(block.blockKey) }));
  const assignedInstructions = publicBlocks.reduce((count, block) => count + block.instructionKeys.length, 0);
  if (assignedInstructions !== instructions.length) diagnostics.push({ code: "INVALID_INSTRUCTION_STREAM",
    message: `${instructions.length - assignedInstructions} decoded instructions were not assigned to a block.`, pc: null });
  const unreachableBlockKeys = publicBlocks.filter((block) => !block.reachable).map((block) => block.blockKey);
  const status = method.code.decode.status === "complete" && diagnostics.length === 0 ? "complete" : "partial";
  return { schemaVersion: 1, kind: "bytecode-cfg-function", functionEntityKey,
    functionEntityId: method.entityId, status, entryBlockKey: entry?.blockKey ?? null,
    blocks: publicBlocks, edges, unreachableBlockKeys, diagnostics,
    coverage: { decodedInstructions: instructions.length, assignedInstructions,
      decodedCodeBytes: method.code.decode.decodedByteLength, totalCodeBytes: method.code.byteLength,
      blocks: publicBlocks.length, reachableBlocks: publicBlocks.length - unreachableBlockKeys.length,
      unreachableBlocks: unreachableBlockKeys.length,
      normalEdges: edges.filter((edge) => edge.kind !== "exception").length,
      exceptionEdges: edges.filter((edge) => edge.kind === "exception").length } };
}

export function validateBytecodeCfg(cfg: BytecodeCfgFunctionV1): readonly string[] {
  const errors: string[] = [];
  const blockKeys = new Set(cfg.blocks.map((block) => block.blockKey));
  const instructionKeys = cfg.blocks.flatMap((block) => block.instructionKeys);
  if (new Set(instructionKeys).size !== instructionKeys.length) errors.push("an instruction belongs to multiple blocks");
  if (instructionKeys.length !== cfg.coverage.assignedInstructions) errors.push("assigned instruction coverage differs");
  if (cfg.coverage.decodedInstructions !== cfg.coverage.assignedInstructions && cfg.status === "complete") {
    errors.push("a complete CFG does not cover every decoded instruction");
  }
  if (cfg.entryBlockKey !== null && !blockKeys.has(cfg.entryBlockKey)) errors.push("entry block is absent");
  if (cfg.edges.some((edge) => !blockKeys.has(edge.fromBlockKey) || !blockKeys.has(edge.toBlockKey))) {
    errors.push("an edge references an absent block");
  }
  if (new Set(cfg.edges.map((edge) => edge.edgeKey)).size !== cfg.edges.length) errors.push("edge keys are not unique");
  const unreachable = cfg.blocks.filter((block) => !block.reachable).map((block) => block.blockKey);
  if (JSON.stringify(unreachable) !== JSON.stringify(cfg.unreachableBlockKeys)) {
    errors.push("unreachable block directory differs from block flags");
  }
  if (cfg.coverage.blocks !== cfg.blocks.length || cfg.coverage.unreachableBlocks !== unreachable.length ||
      cfg.coverage.reachableBlocks !== cfg.blocks.length - unreachable.length) errors.push("block coverage differs");
  return errors;
}

function emptyCfg(method: RawSnapshotFunction, functionEntityKey: string): BytecodeCfgFunctionV1 {
  return { schemaVersion: 1, kind: "bytecode-cfg-function", functionEntityKey,
    functionEntityId: method.entityId, status: "absent", entryBlockKey: null, blocks: [], edges: [],
    unreachableBlockKeys: [], diagnostics: [], coverage: { decodedInstructions: 0, assignedInstructions: 0,
      decodedCodeBytes: "0", totalCodeBytes: "0", blocks: 0, reachableBlocks: 0, unreachableBlocks: 0,
      normalEdges: 0, exceptionEdges: 0 } };
}

function toPublicEdge(edge: PendingEdge, index: number): BytecodeCfgEdge {
  return { edgeKey: `${edge.from.blockKey}@edge:${index}`, fromBlockKey: edge.from.blockKey,
    toBlockKey: edge.to.blockKey, kind: edge.kind, sourceInstructionKey: edge.source.instructionKey,
    tryIndex: edge.tryIndex, catchIndex: edge.catchIndex, catchTypeEntityId: edge.catchTypeEntityId };
}

function comparePendingEdges(left: PendingEdge, right: PendingEdge): number {
  return compareBigInt(left.from.startPc, right.from.startPc) ||
    compareBigInt(decimal(left.source.pc, "instruction PC"), decimal(right.source.pc, "instruction PC")) ||
    edgeKindOrder(left.kind) - edgeKindOrder(right.kind) || compareBigInt(left.to.startPc, right.to.startPc) ||
    (left.tryIndex ?? -1) - (right.tryIndex ?? -1) || (left.catchIndex ?? -1) - (right.catchIndex ?? -1);
}

function edgeKindOrder(kind: BytecodeCfgEdge["kind"]): number {
  return kind === "fallthrough" ? 0 : kind === "branch" ? 1 : 2;
}

function blockKey(functionEntityKey: string, startPc: bigint): string {
  return `${functionEntityKey}@block:${startPc}`;
}

function decimal(value: string, context: string): bigint {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) throw new Error(`${context} is not a canonical decimal integer`);
  return BigInt(value);
}

function compareBigInt(left: bigint, right: bigint): number { return left < right ? -1 : left > right ? 1 : 0; }

function append(index: Map<string, string[]>, key: string, value: string): void {
  const values = index.get(key); if (values === undefined) index.set(key, [value]); else values.push(value);
}
