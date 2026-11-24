import { compareText, planNormalRegions, planProtectedRegions, planRegionWorkgraph, type AstFunctionPlan, type AstRegionNode,
  type SirFunction, type SirOperation } from "@arkreverse/sir";
import { analyzeIteratorRegions } from "./iterator-regions.js";
import { roleValue, isI64Zero, resultDefinitions } from "./operation-utils.js";

export interface ControlFlowSummary {
  readonly strategy: "region-reduction" | "sir-regions" | "normal-regions" | "protected-regions" | "acyclic" | "natural-loop" | "dispatcher";
  readonly localDispatchers: number;
  readonly reductions?: readonly import("@arkreverse/sir").RegionReductionStep[];
  readonly rejected: readonly string[];
  readonly unstructuredTransferCount?: number;
  readonly unstructuredTransfers?: readonly string[];
}
export const ASYNC_PROTOCOL_KINDS = new Set(["Async.Enter", "Async.AwaitUncaught", "Async.Resolve", "Async.Reject",
  "Generator.Suspend", "Generator.Resume", "Generator.GetResumeMode"]);

export interface AsyncProtocolAnalysis {
  readonly isAsync: boolean;
  readonly resumeSourceValueByOperationId: ReadonlyMap<string, string>;
  readonly suspendOperationIdByResumeOperationId: ReadonlyMap<string, string>;
  readonly branchOverridesByBlockId: ReadonlyMap<string, AsyncBranchOverride>;
  readonly elidedOperationIds: ReadonlySet<string>;
  readonly reasons: readonly string[];
}

export interface AsyncBranchOverride {
  readonly successEdgeId: string;
  readonly removedBlockIds: readonly string[];
  readonly elidedOperationIds: readonly string[];
}

export interface ImplicitAsyncRejectionAnalysis {
  readonly exceptionEdgeIds: ReadonlySet<string>;
  readonly handlerBlockIds: ReadonlySet<string>;
  readonly elidedOperationIds: ReadonlySet<string>;
}

export interface AcyclicControlFlowPlan {
  readonly reachableBlockIds: ReadonlySet<string>;
  readonly immediatePostDominatorByBlockId: ReadonlyMap<string, string | null>;
  readonly exceptionGroupsByEntryBlockId: ReadonlyMap<string, AcyclicExceptionGroup>;
  readonly groupedExceptionEdgeIds: ReadonlySet<string>;
  readonly expandedBlockCount: number;
}

interface AcyclicExceptionGroup {
  readonly entryBlockId: string;
  readonly handlerBlockId: string;
  readonly exceptionEdgeIds: readonly string[];
  /** A catch-only region emits its handler once inside the catch; legacy finally groups join at the handler. */
  readonly catchOnly?: boolean;
  readonly normalExitBlockId?: string | null;
}

export interface NaturalLoopControlFlowPlan {
  readonly reachableBlockIds: ReadonlySet<string>;
  readonly immediatePostDominatorByBlockId: ReadonlyMap<string, string | null>;
  readonly headerBlockId: string;
  readonly memberBlockIds: ReadonlySet<string>;
  readonly backEdgeIds: ReadonlySet<string>;
  readonly joinBlockId: string | null;
}

export function analyzeAsyncProtocol(fn: SirFunction, structured = false): AsyncProtocolAnalysis {
  const protocolOperations = fn.operations.filter((operation) => ASYNC_PROTOCOL_KINDS.has(operation.kind));
  if (protocolOperations.length === 0) return { isAsync: false, resumeSourceValueByOperationId: new Map(),
    suspendOperationIdByResumeOperationId: new Map(), branchOverridesByBlockId: new Map(),
    elidedOperationIds: new Set(), reasons: [] };
  const reasons: string[] = [];
  const enters = protocolOperations.filter((operation) => operation.kind === "Async.Enter");
  if (enters.length !== 1) reasons.push(`Async recovery requires exactly one Async.Enter operation, found ${enters.length}.`);
  const resumeSources = new Map<string, string>(); const suspendIds = new Map<string, string>();
  const resumeByModeOperationId = new Map<string, SirOperation>();
  const operationById = new Map(fn.operations.map((operation) => [operation.operationId, operation]));
  // Recovery may split directly after await to preserve its exception edge. Carry
  // the protocol only across a proven one-to-one normal continuation, never a join.
  const awaitPredecessorByBlock = new Map<string, SirOperation>();
  const continuedAwaitIds = new Set<string>();
  for (const block of fn.blocks) {
    const last = operationById.get(block.operationIds.at(-1) ?? "");
    if (last?.kind !== "Async.AwaitUncaught") continue;
    const normal = fn.edges.filter(edge => edge.fromBlockId === block.blockId && edge.kind !== "exception");
    if (normal.length !== 1 || normal[0]!.kind === "resume") continue;
    const target = fn.blocks.find(candidate => candidate.blockId === normal[0]!.toBlockId);
    if (target === undefined || fn.edges.filter(edge => edge.toBlockId === target.blockId).length !== 1) continue;
    const nextProtocol = target.operationIds.map(id => operationById.get(id)).find(operation =>
      operation?.kind.startsWith("Async.") || operation?.kind.startsWith("Generator."));
    if (nextProtocol?.kind !== "Generator.Suspend" || roleValue(nextProtocol, "value") !== last.resultValueIds[0]) continue;
    awaitPredecessorByBlock.set(target.blockId, last); continuedAwaitIds.add(last.operationId);
  }
  for (const block of fn.blocks) {
    let awaited: SirOperation | undefined = awaitPredecessorByBlock.get(block.blockId); let suspended: SirOperation | undefined;
    let resumed: SirOperation | undefined;
    for (const operationId of block.operationIds) {
      const operation = operationById.get(operationId); if (operation === undefined) continue;
      if (operation.kind === "Async.AwaitUncaught") {
        if (awaited !== undefined || suspended !== undefined || resumed !== undefined)
          reasons.push(`Async await protocol overlaps in block ${block.blockId}.`);
        awaited = operation; suspended = undefined; resumed = undefined;
      } else if (operation.kind === "Generator.Suspend") {
        const awaitedResult = awaited?.resultValueIds[0];
        if (awaitedResult === undefined || roleValue(operation, "value") !== awaitedResult)
          reasons.push(`Generator.Suspend ${operation.operationId} is not paired with the preceding async await.`);
        else suspended = operation;
      } else if (operation.kind === "Generator.Resume") {
        const awaitedResult = awaited?.resultValueIds[0];
        if (awaitedResult === undefined || suspended === undefined)
          reasons.push(`Generator.Resume ${operation.operationId} has no preceding async suspension in its block.`);
        else {
          resumeSources.set(operation.operationId, awaitedResult);
          suspendIds.set(operation.operationId, suspended.operationId);
          resumed = operation;
        }
      } else if (operation.kind === "Generator.GetResumeMode") {
        if (resumed === undefined)
          reasons.push(`Generator.GetResumeMode ${operation.operationId} has no preceding async resume in its block.`);
        else resumeByModeOperationId.set(operation.operationId, resumed);
        awaited = undefined; suspended = undefined; resumed = undefined;
      }
    }
    if ((awaited !== undefined && !continuedAwaitIds.has(awaited.operationId)) || suspended !== undefined || resumed !== undefined)
      reasons.push(`Async await protocol is incomplete in block ${block.blockId}.`);
  }
  const resumes = protocolOperations.filter((operation) => operation.kind === "Generator.Resume");
  if (resumes.some((operation) => !resumeSources.has(operation.operationId)))
    reasons.push("At least one generator resume is outside the reviewed async-await protocol.");
  const awaits = protocolOperations.filter((operation) => operation.kind === "Async.AwaitUncaught").length;
  const suspends = protocolOperations.filter((operation) => operation.kind === "Generator.Suspend").length;
  const modes = protocolOperations.filter((operation) => operation.kind === "Generator.GetResumeMode").length;
  if (awaits !== suspends || awaits !== resumes.length || awaits !== modes)
    reasons.push(`Async await protocol counts differ: await=${awaits}, suspend=${suspends}, resume=${resumes.length}, mode=${modes}.`);
  const branchOverrides = new Map<string, AsyncBranchOverride>(); const elided = new Set<string>();
  for (const [modeOperationId, resume] of resumeByModeOperationId) {
    const mode = operationById.get(modeOperationId)!; const override = asyncResumeBranchOverride(fn, mode, resume, structured);
    if (override === undefined) continue;
    const branch = fn.edges.find(edge => edge.edgeId === override.successEdgeId)!;
    branchOverrides.set(branch.fromBlockId, override);
    override.elidedOperationIds.forEach((operationId) => elided.add(operationId));
  }
  return { isAsync: enters.length === 1, resumeSourceValueByOperationId: resumeSources,
    suspendOperationIdByResumeOperationId: suspendIds, branchOverridesByBlockId: branchOverrides,
    elidedOperationIds: elided, reasons: [...new Set(reasons)] };
}

/** Operations already consumed by a reviewed native async translation. Their
 * infrastructure mayThrow annotation cannot introduce another source catch site.
 * Await and ordinary user operations deliberately remain throwable. */
export function nativeAsyncFlowOperations(fn: SirFunction, protocol: AsyncProtocolAnalysis): ReadonlySet<string> {
  const result = new Set<string>();
  if (!protocol.isAsync || protocol.reasons.length) return result;
  const definitions = resultDefinitions(fn);
  const operationsById = new Map(fn.operations.map(op => [op.operationId, op]));
  const roots = (id: string | undefined, seen = new Set<string>()): Set<string> | undefined => {
    if (!id || seen.has(id)) return;
    const op = definitions.get(id), next = new Set(seen).add(id);
    if (!op || !['Core.Move','Core.Phi'].includes(op.kind)) return new Set([id]);
    const values = op.operandValueIds.map(value => roots(value, next));
    return values.length && values.every(value => value !== undefined) ?
      new Set(values.flatMap(value => [...value!])) : undefined;
  };
  const same = (id: string | undefined, target: string | undefined): boolean => {
    const values = roots(id); return !!target && values !== undefined && values.size === 1 && values.has(target);
  };
  for (const [resumeId, suspendId] of protocol.suspendOperationIdByResumeOperationId) {
    const resume = operationsById.get(resumeId), suspend = operationsById.get(suspendId);
    if (!resume || !suspend || !protocol.resumeSourceValueByOperationId.has(resumeId)) continue;
    const block = fn.blocks.find(block => block.blockId === resume.blockId);
    const mode = block?.operationIds.slice(block.operationIds.indexOf(resumeId) + 1)
      .map(id => operationsById.get(id)).find(op => op?.kind === 'Generator.GetResumeMode');
    if (!mode) continue;
    result.add(resumeId); result.add(suspendId); result.add(mode.operationId);
  }
  const enter = fn.operations.find(op => op.kind === 'Async.Enter')?.resultValueIds[0];
  for (const block of fn.blocks) {
    const operations = block.operationIds.map(id => operationsById.get(id)!);
    const returned = operations.at(-1);
    if (returned?.kind !== 'Control.Return') continue;
    for (const [index, op] of operations.entries()) if (op.kind === 'Async.Resolve' &&
      same(op.operandValueIds[op.operandRoles.indexOf('asyncContext')], enter) &&
      same(returned.operandValueIds[returned.operandRoles.indexOf('value')], op.resultValueIds[0]) &&
      operations.slice(index + 1, -1).every(op => op.kind === 'Core.Move')) result.add(op.operationId);
  }
  return result;
}

export function analyzeImplicitAsyncRejectionHandlers(fn: SirFunction,
                                               isAsync: boolean, aliasPhis = false): ImplicitAsyncRejectionAnalysis {
  const exceptionEdgeIds = new Set<string>(); const handlerBlockIds = new Set<string>();
  const elidedOperationIds = new Set<string>();
  if (!isAsync) return { exceptionEdgeIds, handlerBlockIds, elidedOperationIds };
  const operationById = new Map(fn.operations.map((operation) => [operation.operationId, operation]));
  const definitions = resultDefinitions(fn); const edgeById = new Map(fn.edges.map((edge) => [edge.edgeId, edge]));
  const aliasRoots = (id:string,seen=new Set<string>()):Set<string> => {
    if(seen.has(id))return new Set();const op=definitions.get(id),next=new Set(seen).add(id);
    if(op&&['Core.Move','Core.Phi'].includes(op.kind))return new Set(op.operandValueIds.flatMap(v=>[...aliasRoots(v,next)]));
    return new Set([id]);
  };
  const rootValue = (valueId: string): string => {
    if(aliasPhis){const roots=aliasRoots(valueId);if(roots.size===1)return [...roots][0]!;}
    const seen = new Set<string>(); let current = valueId;
    while (!seen.has(current)) {
      seen.add(current); const definition = definitions.get(current);
      if (definition?.kind === "Core.Move") { current = roleValue(definition, "source"); continue; }
      if (definition?.kind === "Core.Phi" && definition.operandValueIds.length > 0 &&
          definition.operandValueIds.every((value) => value === definition.operandValueIds[0])) {
        current = definition.operandValueIds[0]!; continue;
      }
      break;
    }
    return current;
  };
  const candidates = new Set(fn.edges.filter((edge) => edge.kind === "exception").map((edge) => edge.toBlockId));
  for (const blockId of candidates) {
    const block = fn.blocks.find((item) => item.blockId === blockId); if (block === undefined) continue;
    const incoming = block.predecessorEdgeIds.map((edgeId) => edgeById.get(edgeId))
      .filter((edge): edge is SirFunction["edges"][number] => edge !== undefined);
    if (incoming.length === 0 || incoming.some((edge) => edge.kind !== "exception") ||
        block.successorEdgeIds.length !== 0) continue;
    const operations = block.operationIds.map((operationId) => operationById.get(operationId))
      .filter((operation): operation is SirOperation => operation !== undefined);
    if (operations.length !== block.operationIds.length || operations.some((operation) =>
      !["Core.CatchPhi", "Core.Phi", "Core.Move", "Async.Reject", "Control.Return"].includes(operation.kind))) continue;
    const catchPhis = operations.filter((operation) => operation.kind === "Core.CatchPhi");
    const rejects = operations.filter((operation) => operation.kind === "Async.Reject");
    const returns = operations.filter((operation) => operation.kind === "Control.Return");
    if (catchPhis.length !== 1 || rejects.length !== 1 || returns.length !== 1) continue;
    const catchPhi = catchPhis[0]!; const rejected = rejects[0]!; const returned = returns[0]!;
    if(aliasPhis){
      const contextIndex=rejected.operandRoles.indexOf('asyncContext');
      const enters=fn.operations.filter(op=>op.kind==='Async.Enter');
      if(contextIndex<0||enters.length!==1||rootValue(rejected.operandValueIds[contextIndex]!)!==enters[0]!.resultValueIds[0])continue;
    }
    if (operations.indexOf(catchPhi) > operations.indexOf(rejected) ||
        operations.indexOf(rejected) > operations.indexOf(returned)) continue;
    if (operations.filter((operation) => operation.kind === "Core.Phi").some((operation) =>
      operation.operandValueIds.length === 0 ||
      !operation.operandValueIds.every((value) => aliasPhis ? rootValue(value) === rootValue(operation.operandValueIds[0]!) : value === operation.operandValueIds[0]))) continue;
    const catchValueId = catchPhi.resultValueIds[0]; const rejectValueId = rejected.resultValueIds[0];
    const rejectedErrorId = roleValue(rejected, "value"); const returnedValueId = roleValue(returned, "value");
    if (catchValueId === undefined || rejectValueId === undefined || rootValue(rejectedErrorId) !== catchValueId ||
        rootValue(returnedValueId) !== rejectValueId) continue;
    const throwableOperationIds = new Set(catchPhi.phiOperands.filter((operand) => operand.kind === "throwable")
      .flatMap((operand) => operand.throwableOperationId ?? []));
    if (incoming.some((edge) => {
      const source = fn.blocks.find((item) => item.blockId === edge.fromBlockId);
      const sourceOperationId = source?.operationIds.at(-1);
      return sourceOperationId === undefined || !throwableOperationIds.has(sourceOperationId);
    })) continue;
    incoming.forEach((edge) => exceptionEdgeIds.add(edge.edgeId)); handlerBlockIds.add(blockId);
    operations.forEach((operation) => elidedOperationIds.add(operation.operationId));
  }
  return { exceptionEdgeIds, handlerBlockIds, elidedOperationIds };
}

function asyncResumeBranchOverride(fn: SirFunction, mode: SirOperation,
                                   resume: SirOperation, structured = false): AsyncBranchOverride | undefined {
  const block = fn.blocks.find((item) => item.blockId === mode.blockId); if (block === undefined) return undefined;
  const operations = new Map(fn.operations.map((operation) => [operation.operationId, operation]));
  const modeIndex = block.operationIds.indexOf(mode.operationId);
  if (modeIndex < 0) return;
  const suffix: SirOperation[] = [];
  let branchBlock = block;
  const visited = new Set<string>();
  for (let depth = 0; depth < (structured ? 8 : 1); depth++) {
    if (visited.has(branchBlock.blockId)) return;
    visited.add(branchBlock.blockId);
    const tail = branchBlock.operationIds.slice(branchBlock === block ? modeIndex : 0).map(id => operations.get(id)!);
    const end = tail.findIndex(op => op.kind === 'Control.If');
    suffix.push(...(end >= 0 ? tail.slice(0, end + 1) : tail));
    if (end >= 0) break;
    const next = fn.edges.filter(edge => edge.fromBlockId === branchBlock.blockId && edge.kind !== 'exception');
    if (!structured || next.length !== 1 || fn.edges.filter(edge => edge.toBlockId === next[0]!.toBlockId).length !== 1) return;
    const target = fn.blocks.find(block => block.blockId === next[0]!.toBlockId);
    if (!target) return;
    branchBlock = target;
  }
  if (suffix.at(-1)?.kind !== 'Control.If') return;
  const allowedSuffixKinds = new Set(['Generator.GetResumeMode', 'Core.Move', 'Core.ConstantBits',
    'Literal.Integer', 'Dyn.Equal', 'Dyn.NotEqual', 'Dyn.StrictEqual', 'Dyn.StrictNotEqual', 'Control.If']);
  if (suffix.some(op => !allowedSuffixKinds.has(op.kind))) return;
  const outgoing = branchBlock.successorEdgeIds.map(id => fn.edges.find(edge => edge.edgeId === id))
    .filter((edge): edge is SirFunction['edges'][number] => !!edge && edge.kind !== 'exception');
  if (outgoing.length !== 2) return undefined;
  const resumeValueId = resume.resultValueIds[0]; if (resumeValueId === undefined) return undefined;
  const definitions = resultDefinitions(fn);
  const derivesFromResume = (valueId: string, seen = new Set<string>()): boolean => {
    if (valueId === resumeValueId) return true;
    if (seen.has(valueId)) return false;
    const definition = definitions.get(valueId); if (definition?.kind !== "Core.Move") return false;
    const source = definition.operandValueIds[0]; if (source === undefined) return false;
    const next = new Set(seen); next.add(valueId); return derivesFromResume(source, next);
  };
  const throwPath = (firstEdge: SirFunction["edges"][number]): string[] | undefined => {
    const path: string[] = []; let edge = firstEdge;
    for (let depth = 0; depth < 4; depth++) {
      const current = fn.blocks.find((item) => item.blockId === edge.toBlockId); if (current === undefined) return undefined;
      const incoming = current.predecessorEdgeIds.map((edgeId) => fn.edges.find((item) => item.edgeId === edgeId))
        .filter((item): item is SirFunction["edges"][number] => item !== undefined && item.kind !== "exception");
      if (incoming.length !== 1 || incoming[0]!.edgeId !== edge.edgeId) return undefined;
      const currentOperations = current.operationIds.map((operationId) => operations.get(operationId)!);
      if (currentOperations.some((operation) => operation === undefined ||
          !["Core.Move", "Core.Phi", "Control.Jump", "Control.Throw"].includes(operation.kind))) return undefined;
      path.push(current.blockId);
      const thrown = currentOperations.find((operation) => operation.kind === "Control.Throw");
      if (thrown !== undefined) return derivesFromResume(roleValue(thrown, "value")) ? path : undefined;
      const next = current.successorEdgeIds.map((edgeId) => fn.edges.find((item) => item.edgeId === edgeId))
        .filter((item): item is SirFunction["edges"][number] => item !== undefined && item.kind !== "exception");
      if (next.length !== 1) return undefined; edge = next[0]!;
    }
    return undefined;
  };
  const failures = outgoing.map((edge) => ({ edge, blocks: throwPath(edge) }))
    .filter((item): item is { edge: SirFunction["edges"][number]; blocks: string[] } => item.blocks !== undefined);
  if (failures.length !== 1) return undefined;
  const failure = failures[0]!; const success = outgoing.find((edge) => edge.edgeId !== failure.edge.edgeId)!;
  if (structured) {
    // The native await completes in normal resume mode 2. Confirm the branch
    // really tests that mode against a numeric literal, rather than trusting a
    // nearby throw shape or invoking coercion on an unknown value.
    const root = (id: string | undefined, seen = new Set<string>()): SirOperation | undefined => {
      if (!id || seen.has(id)) return;
      const op = definitions.get(id);
      if (op?.kind === 'Core.Move') return root(op.operandValueIds[0], new Set(seen).add(id));
      if (op?.kind === 'Core.Phi') {
        const values = op.operandValueIds.map(value => root(value, new Set(seen).add(id)));
        return values[0] && values.every(value => value === values[0]) ? values[0] : undefined;
      }
      return op;
    };
    const control = suffix.at(-1)!, comparison = root(control.operandValueIds[0]);
    if (!comparison || !['Dyn.Equal','Dyn.NotEqual','Dyn.StrictEqual','Dyn.StrictNotEqual'].includes(comparison.kind) ||
        suffix.some(op => op.kind.startsWith('Dyn.') && op !== comparison)) return;
    const left = root(comparison.operandValueIds[0]), right = root(comparison.operandValueIds[1]);
    const literal = left === mode ? right : right === mode ? left : undefined;
    const text = literal?.kind === 'Literal.Integer' ? literal.immediates[0]?.value : undefined;
    if (!text || !/^-?\d+$/.test(text) || !Number.isSafeInteger(Number(text))) return;
    const equal = Number(text) === 2;
    const truth = ['Dyn.NotEqual','Dyn.StrictNotEqual'].includes(comparison.kind) ? !equal : equal;
    const normalized = outgoing.every(edge => edge.evidence === 'raw-cfg-fallthrough' || edge.evidence === 'raw-cfg-branch');
    if (!normalized && control.conditionCode !== 1 && control.conditionCode !== 2) return;
    const trueSide = normalized || control.conditionCode === 2;
    if (success.kind !== (truth === trueSide ? 'true' : 'false')) return;
  }
  const removedOperationIds = failure.blocks.flatMap((blockId) =>
    fn.blocks.find((item) => item.blockId === blockId)?.operationIds ?? []);
  return { successEdgeId: success.edgeId, removedBlockIds: failure.blocks,
    elidedOperationIds: [...suffix.map((operation) => operation.operationId), ...removedOperationIds] };
}

export function requiresControlFlowDispatcher(fn: SirFunction, plan: AstFunctionPlan): boolean {
  const structuredTransfers = new Set(["next", "if-true", "if-false", "loop-body", "loop-exit", "continue", "break"]);
  const reachable = reachableFunctionBlocks(fn);
  const blockIdByNodeId = new Map(plan.blockNodes.map((item) => [item.nodeId, item.blockId]));
  const regionIsReachable = (region: AstRegionNode): boolean => region.childNodeIds.some((nodeId) => {
    const blockId = blockIdByNodeId.get(nodeId);
    return blockId !== undefined ? reachable.has(blockId) : true;
  });
  return fn.edges.some(edge => edge.kind === "exception" && reachable.has(edge.fromBlockId)) ||
    plan.regionNodes.some((item) => regionIsReachable(item) &&
      (!["sequence", "if", "loop"].includes(item.kind) || item.status !== "recovered")) ||
    plan.transfers.some((item) => reachable.has(item.fromBlockId) && !structuredTransfers.has(item.kind)) ||
    plan.edgeCopies.some((item) => item.placement === "synthetic-edge-block" &&
      reachable.has(fn.edges.find((edge) => edge.edgeId === item.edgeId)?.fromBlockId ?? "") &&
      !["if-true", "if-false", "loop-body", "loop-exit", "continue", "break"].includes(
        plan.transfers.find((transfer) => transfer.edgeId === item.edgeId)?.kind ?? ""));
}

function planAcyclicControlFlow(fn: SirFunction, plan: AstFunctionPlan,
                                branchOverrides: ReadonlyMap<string, AsyncBranchOverride>,
                                ignoredExceptionEdgeIds: ReadonlySet<string>, onReject: (reason: string) => void): AcyclicControlFlowPlan | null {
  const reject = (reason: string) => { onReject(reason); return null; };
  if (fn.entryBlockId === null) return null;
  // This emitter duplicates terminal handler paths. Bound expansion after exception refinement;
  // the existing block dispatcher preserves the same edges without copying every handler path.
  const reachable = reachableFunctionBlocks(fn, branchOverrides, ignoredExceptionEdgeIds);
  const blocks = new Map(fn.blocks.map((block) => [block.blockId, block]));
  const edges = new Map(fn.edges.map((edge) => [edge.edgeId, edge]));
  const transfers = new Map(plan.transfers.map((transfer) => [transfer.edgeId, transfer]));
  const successors = new Map<string, string[]>();
  for (const blockId of reachable) {
    const block = blocks.get(blockId); if (block === undefined) return null;
    const override = branchOverrides.get(blockId);
    const outgoing = (override === undefined ? block.successorEdgeIds : [override.successEdgeId])
      .filter((edgeId) => !ignoredExceptionEdgeIds.has(edgeId)).map((edgeId) => edges.get(edgeId))
      .filter((edge): edge is SirFunction["edges"][number] => edge !== undefined);
    const exceptionEdges = outgoing.filter((edge) => edge.kind === "exception");
    const normalEdges = outgoing.filter((edge) => edge.kind !== "exception" && edge.kind !== "resume");
    if (outgoing.some((edge) => edge.kind === "resume") || exceptionEdges.length > 1 || normalEdges.length > 2 ||
        (exceptionEdges.length === 1 && normalEdges.length > 1)) return null;
    if (normalEdges.length === 2) {
      const sides = normalEdges.map((edge) => branchSide(edge.kind, transfers.get(edge.edgeId)?.kind));
      if (!sides.includes(true) || !sides.includes(false)) return null;
    }
    successors.set(blockId, normalEdges.map((edge) => edge.toBlockId));
  }
  const visiting = new Set<string>(); const visited = new Set<string>(); let cyclic = false;
  const visit = (blockId: string) => {
    if (visiting.has(blockId)) { cyclic = true; return; }
    if (visited.has(blockId)) return;
    visiting.add(blockId); for (const successor of successors.get(blockId) ?? []) visit(successor);
    visiting.delete(blockId); visited.add(blockId);
  };
  for (const blockId of reachable) visit(blockId);
  if (cyclic) return reject("acyclic-cycle");
  const ordinaryReachable = new Set<string>(); const pending = [fn.entryBlockId];
  while (pending.length > 0) {
    const blockId = pending.pop()!; if (ordinaryReachable.has(blockId)) continue;
    ordinaryReachable.add(blockId); for (const successor of successors.get(blockId) ?? []) pending.push(successor);
  }

  let virtualExit = "__ark_virtual_exit__";
  while (blocks.has(virtualExit)) virtualExit += "_";
  const universe = new Set([...reachable, virtualExit]);
  const postDominators = new Map<string, Set<string>>([[virtualExit, new Set([virtualExit])]]);
  for (const blockId of reachable) postDominators.set(blockId, new Set(universe));
  let changed = true;
  while (changed) {
    changed = false;
    for (const blockId of [...reachable].reverse()) {
      const adjacent = successors.get(blockId)?.length === 0 ? [virtualExit] : successors.get(blockId)!;
      const intersection = new Set(postDominators.get(adjacent[0]!)!);
      for (const successor of adjacent.slice(1)) for (const candidate of [...intersection])
        if (!postDominators.get(successor)!.has(candidate)) intersection.delete(candidate);
      const next = new Set([blockId, ...intersection]); const previous = postDominators.get(blockId)!;
      if (next.size !== previous.size || [...next].some((candidate) => !previous.has(candidate))) {
        postDominators.set(blockId, next); changed = true;
      }
    }
  }
  const immediate = new Map<string, string | null>();
  for (const blockId of reachable) {
    const strict = [...postDominators.get(blockId)!].filter((candidate) => candidate !== blockId)
      .sort((left, right) => postDominators.get(right)!.size - postDominators.get(left)!.size ||
        compareText(left, right));
    immediate.set(blockId, strict[0] === virtualExit ? null : strict[0] ?? null);
  }

  const exceptionGroups = new Map<string, AcyclicExceptionGroup>(); const groupedEdges = new Set<string>();
  const ordinaryOrder = [...ordinaryReachable];
  const predecessors = new Map(ordinaryOrder.map((blockId) => [blockId, ordinaryOrder.filter((candidate) =>
    successors.get(candidate)?.includes(blockId))]));
  const dominators = new Map<string, Set<string>>();
  for (const blockId of ordinaryOrder) dominators.set(blockId,
    blockId === fn.entryBlockId ? new Set([blockId]) : new Set(ordinaryOrder));
  changed = true;
  while (changed) {
    changed = false;
    for (const blockId of ordinaryOrder) {
      if (blockId === fn.entryBlockId) continue;
      const incoming = predecessors.get(blockId) ?? []; const intersection = incoming.length === 0 ? new Set<string>()
        : new Set(dominators.get(incoming[0]!)!);
      for (const predecessor of incoming.slice(1)) for (const candidate of [...intersection])
        if (!dominators.get(predecessor)!.has(candidate)) intersection.delete(candidate);
      const next = new Set([blockId, ...intersection]); const previous = dominators.get(blockId)!;
      if (next.size !== previous.size || [...next].some((candidate) => !previous.has(candidate))) {
        dominators.set(blockId, next); changed = true;
      }
    }
  }
  const exceptionEdges = fn.edges.filter((item) => item.kind === "exception" &&
    !ignoredExceptionEdgeIds.has(item.edgeId) && reachable.has(item.fromBlockId));
  const handlers = [...new Set(exceptionEdges.map((edge) => edge.toBlockId))];
  const copyByEdge = new Map(plan.edgeCopies.map((copy) => [copy.edgeId, copy]));
  // Recover a bounded ordinary catch from the original protection range. A common
  // handler alone is insufficient: wrapping a prefix outside the table would catch
  // exceptions the original program must propagate.
  const region = fn.exceptionRegions?.length === 1 ? fn.exceptionRegions[0] : undefined;
  if (region?.catchAll && region.entryBlockId !== null && region.handlerBlockId !== null &&
      ordinaryReachable.has(region.entryBlockId) && !ordinaryReachable.has(region.handlerBlockId)) {
    const protectedBlocks = new Set(region.protectedBlockIds);
    const handlerEdges = exceptionEdges.filter(edge => edge.toBlockId === region.handlerBlockId);
    const outsideEntries = fn.edges.filter(edge => edge.kind !== "exception" && !protectedBlocks.has(edge.fromBlockId) &&
      protectedBlocks.has(edge.toBlockId) && reachable.has(edge.fromBlockId));
    const exits = [...new Set([...protectedBlocks].flatMap(block => successors.get(block) ?? [])
      .filter(block => !protectedBlocks.has(block)))];
    const copyShapes = new Set(handlerEdges.map(edge => JSON.stringify(copyByEdge.get(edge.edgeId)?.sequentialMoves ?? [])));
    const handlerOperations = new Map(fn.operations.map(operation => [operation.operationId, operation]));
    const catchPhi = blocks.get(region.handlerBlockId)?.operationIds.map(id => handlerOperations.get(id))
      .find(operation => operation?.kind === "Core.CatchPhi");
    const throwableIds = new Set(catchPhi?.phiOperands.filter(operand => operand.kind === "throwable")
      .map(operand => operand.throwableOperationId) ?? []);
    const noReentry = (start: string): boolean => {
      const seen = new Set<string>(), work = [start];
      while (work.length) { const current = work.pop()!; if (seen.has(current)) continue; seen.add(current);
        if (protectedBlocks.has(current)) return false; work.push(...successors.get(current) ?? []); }
      return true;
    };
    if (handlerEdges.length > 0 && exceptionEdges.length === handlerEdges.length && exits.length <= 1 &&
        (exits.length === 0 || postDominators.get(region.entryBlockId)?.has(exits[0]!)) &&
        !protectedBlocks.has(region.handlerBlockId) && outsideEntries.every(edge => edge.toBlockId === region.entryBlockId) &&
        handlerEdges.every(edge => protectedBlocks.has(edge.fromBlockId) &&
          throwableIds.has(blocks.get(edge.fromBlockId)?.operationIds.at(-1) ?? "")) &&
        [...protectedBlocks].every(block => ordinaryReachable.has(block) && dominators.get(block)?.has(region.entryBlockId!)) &&
        copyShapes.size === 1 && catchPhi !== undefined && noReentry(region.handlerBlockId)) {
      const group: AcyclicExceptionGroup = {entryBlockId: region.entryBlockId, handlerBlockId: region.handlerBlockId,
        exceptionEdgeIds: handlerEdges.map(edge => edge.edgeId).sort(compareText), catchOnly: true,
        normalExitBlockId: exits[0] ?? null};
      exceptionGroups.set(group.entryBlockId, group); group.exceptionEdgeIds.forEach(id => groupedEdges.add(id));
    }
  }
  for (const handlerBlockId of handlers.filter((handler) => ordinaryReachable.has(handler))) {
    const handlerEdges = exceptionEdges.filter((edge) => edge.toBlockId === handlerBlockId &&
      ordinaryReachable.has(edge.fromBlockId));
    if (handlerEdges.length === 0) return null;
    let common = new Set(dominators.get(handlerEdges[0]!.fromBlockId)!);
    for (const edge of handlerEdges.slice(1)) for (const candidate of [...common])
      if (!dominators.get(edge.fromBlockId)!.has(candidate)) common.delete(candidate);
    const entryBlockId = [...common].sort((left, right) => dominators.get(right)!.size - dominators.get(left)!.size ||
      compareText(left, right))[0];
    if (entryBlockId === undefined || !postDominators.get(entryBlockId)?.has(handlerBlockId) ||
        exceptionGroups.has(entryBlockId)) return null;
    const protectedBlocks = new Set<string>(); const work = [entryBlockId];
    while (work.length > 0) {
      const blockId = work.pop()!; if (blockId === handlerBlockId || protectedBlocks.has(blockId)) continue;
      protectedBlocks.add(blockId); for (const successor of successors.get(blockId) ?? []) work.push(successor);
    }
    if (handlerEdges.some((edge) => !protectedBlocks.has(edge.fromBlockId)) || exceptionEdges.some((edge) =>
      protectedBlocks.has(edge.fromBlockId) && edge.toBlockId !== handlerBlockId)) return null;
    const copyShapes = new Set(handlerEdges.map((edge) => JSON.stringify(
      copyByEdge.get(edge.edgeId)?.sequentialMoves ?? [])));
    if (copyShapes.size !== 1) return null;
    const handler = blocks.get(handlerBlockId)!; const handlerOperations = new Map(fn.operations.map((op) => [op.operationId, op]));
    const catchPhi = handler.operationIds.map((operationId) => handlerOperations.get(operationId))
      .find((operation) => operation?.kind === "Core.CatchPhi");
    const throwableIds = new Set(catchPhi?.phiOperands.filter((operand) => operand.kind === "throwable")
      .map((operand) => operand.throwableOperationId) ?? []);
    if (catchPhi === undefined || handlerEdges.some((edge) => {
      const source = blocks.get(edge.fromBlockId)?.operationIds.at(-1); return source === undefined || !throwableIds.has(source);
    })) return null;
    const group = { entryBlockId, handlerBlockId,
      exceptionEdgeIds: handlerEdges.map((edge) => edge.edgeId).sort(compareText) };
    exceptionGroups.set(entryBlockId, group); group.exceptionEdgeIds.forEach((edgeId) => groupedEdges.add(edgeId));
  }
  if (exceptionEdges.some((edge) => ordinaryReachable.has(edge.toBlockId) && !groupedEdges.has(edge.edgeId)))
    return reject("acyclic-shared-handler-entry");
  if (exceptionEdges.filter(edge => !groupedEdges.has(edge.edgeId)).length > 64) return reject("acyclic-handler-budget");

  const expansionLimit = Math.max(256, reachable.size * 8); const memo = new Map<string, number>();
  const expansion = (start: string, stop: string | null, active = new Set<string>()): number => {
    const key = `${start}\u0000${stop ?? virtualExit}`; const known = memo.get(key); if (known !== undefined) return known;
    if (active.has(key)) return Number.POSITIVE_INFINITY;
    const nextActive = new Set(active); nextActive.add(key); let count = 0; let current: string | null = start;
    while (current !== null && current !== stop) {
      if (++count > expansionLimit) return Number.POSITIVE_INFINITY;
      const adjacent: readonly string[] = successors.get(current) ?? [];
      if (adjacent.length === 0) { current = null; break; }
      if (adjacent.length === 1) { current = adjacent[0]!; continue; }
      const join: string | null = immediate.get(current) ?? null;
      for (const successor of adjacent) {
        count += successor === join ? 0 : expansion(successor, join, nextActive);
        if (count > expansionLimit) return Number.POSITIVE_INFINITY;
      }
      current = join;
    }
    if (stop !== null && current !== stop) return Number.POSITIVE_INFINITY;
    memo.set(key, count); return count;
  };
  let expandedBlocks = expansion(fn.entryBlockId, null);
  for (const group of exceptionGroups.values()) if (group.catchOnly) expandedBlocks += expansion(group.handlerBlockId, null);
  if (expandedBlocks > expansionLimit) return reject("acyclic-expansion-budget");
  for (const edge of exceptionEdges.filter((item) => !groupedEdges.has(item.edgeId))) {
    expandedBlocks += expansion(edge.toBlockId, null);
    if (expandedBlocks > expansionLimit) return reject("acyclic-expansion-budget");
  }
  return { reachableBlockIds: reachable, immediatePostDominatorByBlockId: immediate,
    expandedBlockCount: expandedBlocks, exceptionGroupsByEntryBlockId: exceptionGroups, groupedExceptionEdgeIds: groupedEdges };
}

function planNaturalLoopControlFlow(fn: SirFunction, plan: AstFunctionPlan,
                                    branchOverrides: ReadonlyMap<string, AsyncBranchOverride>,
                                    ignoredExceptionEdgeIds: ReadonlySet<string>, onReject: (reason: string) => void): NaturalLoopControlFlowPlan | null {
  if (fn.entryBlockId === null) return null;
  // Like the acyclic emitter, this emitter expands handler paths recursively.
  // Many protected operations must use the bounded block dispatcher instead.
  if (fn.edges.filter(edge => edge.kind === "exception" && !ignoredExceptionEdgeIds.has(edge.edgeId)).length > 64) {
    onReject("natural-loop-handler-budget");
    return null;
  }
  const reachable = reachableFunctionBlocks(fn, branchOverrides, ignoredExceptionEdgeIds);
  const blocks = new Map(fn.blocks.map((block) => [block.blockId, block]));
  const edges = new Map(fn.edges.map((edge) => [edge.edgeId, edge]));
  const transfers = new Map(plan.transfers.map((transfer) => [transfer.edgeId, transfer]));
  const successors = new Map<string, string[]>(); const activeEdgeIds = new Set<string>();
  for (const blockId of reachable) {
    const block = blocks.get(blockId); if (block === undefined) return null;
    const override = branchOverrides.get(blockId);
    const outgoing = (override === undefined ? block.successorEdgeIds : [override.successEdgeId])
      .filter((edgeId) => !ignoredExceptionEdgeIds.has(edgeId))
      .map((edgeId) => edges.get(edgeId))
      .filter((edge): edge is SirFunction["edges"][number] => edge !== undefined);
    outgoing.forEach((edge) => activeEdgeIds.add(edge.edgeId));
    const exceptionEdges = outgoing.filter((edge) => edge.kind === "exception");
    const normalEdges = outgoing.filter((edge) => edge.kind !== "exception" && edge.kind !== "resume");
    if (outgoing.some((edge) => edge.kind === "resume") || exceptionEdges.length > 1 || normalEdges.length > 2 ||
        (exceptionEdges.length === 1 && normalEdges.length > 1)) return null;
    if (normalEdges.length === 2) {
      const sides = normalEdges.map((edge) => branchSide(edge.kind, transfers.get(edge.edgeId)?.kind));
      if (!sides.includes(true) || !sides.includes(false)) return null;
    }
    successors.set(blockId, normalEdges.map((edge) => edge.toBlockId));
  }
  const ordinaryReachable = new Set<string>(); const pending = [fn.entryBlockId];
  while (pending.length > 0) {
    const blockId = pending.pop()!; if (ordinaryReachable.has(blockId)) continue;
    ordinaryReachable.add(blockId); for (const successor of successors.get(blockId) ?? []) pending.push(successor);
  }
  const order = [...ordinaryReachable];
  const predecessors = new Map(order.map((blockId) => [blockId,
    order.filter((candidate) => successors.get(candidate)?.includes(blockId))]));
  const dominators = new Map<string, Set<string>>();
  for (const blockId of order) dominators.set(blockId,
    blockId === fn.entryBlockId ? new Set([blockId]) : new Set(order));
  let changed = true;
  while (changed) {
    changed = false;
    for (const blockId of order) {
      if (blockId === fn.entryBlockId) continue;
      const incoming = predecessors.get(blockId) ?? []; const intersection = incoming.length === 0 ? new Set<string>()
        : new Set(dominators.get(incoming[0]!)!);
      for (const predecessor of incoming.slice(1)) for (const candidate of [...intersection])
        if (!dominators.get(predecessor)!.has(candidate)) intersection.delete(candidate);
      const next = new Set([blockId, ...intersection]); const previous = dominators.get(blockId)!;
      if (next.size !== previous.size || [...next].some((candidate) => !previous.has(candidate))) {
        dominators.set(blockId, next); changed = true;
      }
    }
  }
  const backEdges = fn.edges.filter((edge) => activeEdgeIds.has(edge.edgeId) && ordinaryReachable.has(edge.fromBlockId) &&
    dominators.get(edge.fromBlockId)?.has(edge.toBlockId));
  const headers = [...new Set(backEdges.map((edge) => edge.toBlockId))];
  if (headers.length !== 1 || backEdges.length === 0) return null;
  const headerBlockId = headers[0]!; const members = new Set([headerBlockId]); const work = backEdges.map((edge) => edge.fromBlockId);
  while (work.length > 0) {
    const blockId = work.pop()!; if (members.has(blockId)) continue;
    members.add(blockId); for (const predecessor of predecessors.get(blockId) ?? []) work.push(predecessor);
  }
  if (fn.edges.some((edge) => activeEdgeIds.has(edge.edgeId) && ordinaryReachable.has(edge.fromBlockId) &&
      members.has(edge.toBlockId) &&
      !members.has(edge.fromBlockId) && edge.toBlockId !== headerBlockId)) return null;
  const backEdgeIds = new Set(backEdges.map((edge) => edge.edgeId));
  const dagSuccessors = new Map([...successors].map(([blockId, targets]) => [blockId, targets.filter((target) =>
    !fn.edges.some((edge) => edge.fromBlockId === blockId && edge.toBlockId === target && backEdgeIds.has(edge.edgeId)))]));
  const visiting = new Set<string>(); const visited = new Set<string>(); let cyclic = false;
  const visit = (blockId: string) => {
    if (visiting.has(blockId)) { cyclic = true; return; }
    if (visited.has(blockId)) return;
    visiting.add(blockId); for (const successor of dagSuccessors.get(blockId) ?? []) visit(successor);
    visiting.delete(blockId); visited.add(blockId);
  };
  for (const blockId of reachable) visit(blockId);
  if (cyclic) return null;
  // Exception handlers emitted via emitOuterPath must not re-enter the loop (or create an exception cycle).
  const activeExceptionEdges = fn.edges.filter((edge) => activeEdgeIds.has(edge.edgeId) && edge.kind === "exception");
  if (activeExceptionEdges.length > 0) {
    const excTargets = new Map<string, string[]>();
    for (const edge of activeExceptionEdges) {
      excTargets.set(edge.fromBlockId, [...(excTargets.get(edge.fromBlockId) ?? []), edge.toBlockId]);
    }
    for (const edge of activeExceptionEdges) {
      const seen = new Set<string>();
      const queue = [edge.toBlockId];
      while (queue.length > 0) {
        const current = queue.pop()!;
        if (members.has(current)) return null;
        if (seen.has(current)) continue;
        seen.add(current);
        for (const next of successors.get(current) ?? []) queue.push(next);
        for (const next of excTargets.get(current) ?? []) queue.push(next);
      }
    }
  }
  let virtualExit = "__ark_virtual_exit__"; while (blocks.has(virtualExit)) virtualExit += "_";
  const universe = new Set([...reachable, virtualExit]);
  const postDominators = new Map<string, Set<string>>([[virtualExit, new Set([virtualExit])]]);
  for (const blockId of reachable) postDominators.set(blockId, new Set(universe));
  changed = true;
  while (changed) {
    changed = false;
    for (const blockId of [...reachable].reverse()) {
      const adjacent = dagSuccessors.get(blockId)?.length === 0 ? [virtualExit] : dagSuccessors.get(blockId)!;
      const intersection = new Set(postDominators.get(adjacent[0]!)!);
      for (const successor of adjacent.slice(1)) for (const candidate of [...intersection])
        if (!postDominators.get(successor)!.has(candidate)) intersection.delete(candidate);
      const next = new Set([blockId, ...intersection]); const previous = postDominators.get(blockId)!;
      if (next.size !== previous.size || [...next].some((candidate) => !previous.has(candidate))) {
        postDominators.set(blockId, next); changed = true;
      }
    }
  }
  const immediate = new Map<string, string | null>();
  for (const blockId of reachable) {
    const strict = [...postDominators.get(blockId)!].filter((candidate) => candidate !== blockId)
      .sort((left, right) => postDominators.get(right)!.size - postDominators.get(left)!.size || compareText(left, right));
    immediate.set(blockId, strict[0] === virtualExit ? null : strict[0] ?? null);
  }
  const exitTargets = fn.edges.filter((edge) => activeEdgeIds.has(edge.edgeId) &&
    members.has(edge.fromBlockId) && !members.has(edge.toBlockId))
    .map((edge) => edge.toBlockId);
  let joinBlockId: string | null = null;
  if (exitTargets.length > 0) {
    const common = new Set(postDominators.get(exitTargets[0]!)!);
    for (const target of exitTargets.slice(1)) for (const candidate of [...common])
      if (!postDominators.get(target)!.has(candidate)) common.delete(candidate);
    const nearest = [...common].filter((candidate) => candidate === virtualExit || !members.has(candidate))
      .sort((left, right) => postDominators.get(right)!.size - postDominators.get(left)!.size || compareText(left, right))[0];
    joinBlockId = nearest === undefined || nearest === virtualExit ? null : nearest;
  }
  const operationById = new Map(fn.operations.map((operation) => [operation.operationId, operation]));
  const terminationMemo = new Map<string, boolean>();
  const terminates = (blockId: string): boolean => {
    const known = terminationMemo.get(blockId); if (known !== undefined) return known;
    const block = blocks.get(blockId); if (block === undefined) return false;
    const terminal = block.operationIds.some((operationId) => {
      const kind = operationById.get(operationId)?.kind;
      return kind === "Control.Return" || kind === "Control.ReturnUndefined" || kind === "Control.Throw";
    });
    if (terminal) { terminationMemo.set(blockId, true); return true; }
    const adjacent = dagSuccessors.get(blockId) ?? [];
    const result = adjacent.length > 0 && adjacent.every(terminates); terminationMemo.set(blockId, result); return result;
  };
  if (joinBlockId === null && exitTargets.some((target) => !terminates(target))) return null;
  const exceptionEdges = fn.edges.filter((edge) => activeEdgeIds.has(edge.edgeId) &&
    reachable.has(edge.fromBlockId) && edge.kind === "exception");
  if (exceptionEdges.some((edge) => ordinaryReachable.has(edge.toBlockId) || !terminates(edge.toBlockId))) return null;
  return { reachableBlockIds: reachable, immediatePostDominatorByBlockId: immediate,
    headerBlockId, memberBlockIds: members, backEdgeIds, joinBlockId };
}

export function reachableFunctionBlocks(fn: SirFunction,
                                 branchOverrides: ReadonlyMap<string, AsyncBranchOverride> = new Map(),
                                 ignoredEdgeIds: ReadonlySet<string> = new Set()): Set<string> {
  const reachable = new Set<string>();
  if (fn.entryBlockId === null) return reachable;
  const successors = new Map(fn.blocks.map((block) => [block.blockId,
    (branchOverrides.get(block.blockId) === undefined ? block.successorEdgeIds :
      [branchOverrides.get(block.blockId)!.successEdgeId])
      .filter((edgeId) => !ignoredEdgeIds.has(edgeId))
      .map((edgeId) => fn.edges.find((edge) => edge.edgeId === edgeId)?.toBlockId)
      .filter((blockId): blockId is string => blockId !== undefined)]));
  const pending = [fn.entryBlockId];
  while (pending.length > 0) {
    const blockId = pending.pop()!;
    if (reachable.has(blockId)) continue;
    reachable.add(blockId);
    for (const successor of successors.get(blockId) ?? []) pending.push(successor);
  }
  return reachable;
}

export function controlFlowDispatcherReasons(fn: SirFunction, plan: AstFunctionPlan): string[] {
  const reasons: string[] = [];
  if (fn.entryBlockId === null) reasons.push("The control-flow dispatcher requires an entry block.");
  if (plan.unresolvedPhiOperands.some((item) => item.reason !== "catch-phi-throwable"))
    reasons.push("The control-flow dispatcher cannot place unresolved ordinary Phi operands.");
  if (fn.edges.some((edge) => edge.kind === "resume"))
    reasons.push("The control-flow dispatcher does not yet support resume edges.");
  const blockIds = new Set(plan.blockNodes.map((item) => item.blockId));
  if (fn.blocks.some((block) => !blockIds.has(block.blockId)))
    reasons.push("The control-flow dispatcher is missing an AST block.");
  const operations = new Map(fn.operations.map((operation) => [operation.operationId, operation]));
  const transfers = new Map(plan.transfers.map((transfer) => [transfer.edgeId, transfer]));
  for (const block of fn.blocks) {
    const outgoing = block.successorEdgeIds.map((edgeId) => fn.edges.find((edge) => edge.edgeId === edgeId))
      .filter((edge): edge is SirFunction["edges"][number] => edge !== undefined);
    const exceptionEdges = outgoing.filter((edge) => edge.kind === "exception");
    const normalEdges = outgoing.filter((edge) => edge.kind !== "exception");
    if (exceptionEdges.length > 1)
      reasons.push(`Block ${block.blockId} has more than one exception handler.`);
    if (normalEdges.length > 2) {
      reasons.push(`Block ${block.blockId} has more than two successors without a recoverable switch selector.`);
      continue;
    }
    if (normalEdges.length !== 2) continue;
    const control = block.operationIds.map((id) => operations.get(id)).find((operation) => operation?.kind === "Control.If");
    const branches = normalEdges.map((edge) => branchSide(edge.kind, transfers.get(edge.edgeId)?.kind));
    if (control === undefined || !branches.includes(true) || !branches.includes(false))
      reasons.push(`Block ${block.blockId} has no reviewed two-way branch mapping.`);
  }
  const exceptionSources = new Set(fn.edges.filter((edge) => edge.kind === "exception").flatMap((edge) => {
    const source = fn.blocks.find((block) => block.blockId === edge.fromBlockId);
    return source?.operationIds.at(-1) ?? [];
  }));
  for (const item of plan.unresolvedPhiOperands.filter((operand) => operand.reason === "catch-phi-throwable")) {
    const operation = operations.get(item.operationId); const phi = operation?.phiOperands[item.operandIndex];
    if (operation?.kind !== "Core.CatchPhi" || phi?.throwableOperationId === null ||
        phi?.throwableOperationId === undefined || !exceptionSources.has(phi.throwableOperationId))
      reasons.push(`CatchPhi ${item.operationId} has no matching exception edge.`);
  }
  return reasons;
}

export function branchSide(edgeKind: SirFunction["edges"][number]["kind"], transferKind?: AstFunctionPlan["transfers"][number]["kind"]): boolean | null {
  if (edgeKind === "true" || transferKind === "if-true") return true;
  if (edgeKind === "false" || transferKind === "if-false") return false;
  return null;
}

export function planFunctionControlFlow(fn: SirFunction, plan: AstFunctionPlan, asyncProtocol: AsyncProtocolAnalysis,
                                 implicitAsyncRejection = analyzeImplicitAsyncRejectionHandlers(fn, asyncProtocol.isAsync),
                                 regionRecovery = false) {
  if (fn.functionId !== plan.functionId || fn.graphRevision !== plan.graphRevision)
    throw new Error("Control-flow input belongs to another function revision");
  if(regionRecovery) implicitAsyncRejection=analyzeImplicitAsyncRejectionHandlers(fn,asyncProtocol.isAsync,true);
  const sirBlocks = new Map(fn.blocks.map(block => [block.blockId, block]));
  const edgesById = new Map(fn.edges.map(edge => [edge.edgeId, edge]));
  const operationById = new Map(fn.operations.map(op => [op.operationId, op]));
  const needsDispatcher = requiresControlFlowDispatcher(fn, plan) || asyncProtocol.branchOverridesByBlockId.size > 0;
  const selectedEdges = new Map([...asyncProtocol.branchOverridesByBlockId].map(([id, override]) => [id, override.successEdgeId]));
  const rejected: string[] = [];
  const onReject = (reason: string) => { rejected.push(reason); };
  const mergeCatch = (edgeIds: readonly string[], handler: string): string | undefined => {
    const throwableIds = edgeIds.map(id => sirBlocks.get(edgesById.get(id)!.fromBlockId)?.operationIds.at(-1));
    const candidates = sirBlocks.get(handler)?.operationIds.map(id => operationById.get(id)!).filter(op => op.kind === "Core.CatchPhi");
    const caught = candidates?.length === 1 ? candidates[0] : undefined;
    const valueId = caught && throwableIds.every(id => id !== undefined && caught.phiOperands.some(operand =>
      operand.kind === "throwable" && operand.throwableOperationId === id)) ? caught.resultValueIds[0] : undefined;
    return valueId && plan.bindings.some(binding => binding.valueId === valueId) ? valueId : undefined;
  };
  const tryNormal = needsDispatcher || plan.regionNodes.some(region => region.kind === "loop");
  const normalCandidate = !regionRecovery && tryNormal ? planNormalRegions(fn, selectedEdges, implicitAsyncRejection.exceptionEdgeIds, "region", onReject) : null;
  const normalControlFlow = normalCandidate && (normalCandidate.loopCount > 0 || normalCandidate.localDispatcherCount > 0 ||
    needsDispatcher) ? normalCandidate : null;
  if (normalCandidate && normalControlFlow === null) onReject("normal-no-new-regions");
  const protectedFlow = regionRecovery ? planRegionWorkgraph(fn, implicitAsyncRejection.exceptionEdgeIds, selectedEdges, mergeCatch, onReject, analyzeIteratorRegions(fn), true, nativeAsyncFlowOperations(fn, asyncProtocol)) : normalControlFlow === null && needsDispatcher
    ? planProtectedRegions(fn, implicitAsyncRejection.exceptionEdgeIds,
      selectedEdges, mergeCatch, onReject) : null;
  if(regionRecovery && protectedFlow?.retained?.size)for(const retained of protectedFlow.retained.values())
    onReject(`region-protocol-retained:${retained.entry}`);
  const dispatch = regionRecovery || needsDispatcher || normalControlFlow !== null;
  const acyclicControlFlow = !regionRecovery && dispatch && normalControlFlow === null && protectedFlow === null ? planAcyclicControlFlow(fn, plan,
    asyncProtocol.branchOverridesByBlockId, implicitAsyncRejection.exceptionEdgeIds, onReject) : null;
  if (!regionRecovery && dispatch && normalControlFlow === null && protectedFlow === null && acyclicControlFlow === null &&
      !rejected.some(reason => reason.startsWith("acyclic-"))) onReject("acyclic-region-proof");
  const naturalLoopControlFlow = !regionRecovery && dispatch && normalControlFlow === null && protectedFlow === null && acyclicControlFlow === null
    ? planNaturalLoopControlFlow(fn, plan, asyncProtocol.branchOverridesByBlockId,
      implicitAsyncRejection.exceptionEdgeIds, onReject) : null;
  const strategy = regionRecovery && protectedFlow ? "region-reduction" : normalControlFlow ? "normal-regions" : protectedFlow ? "protected-regions" :
    acyclicControlFlow ? "acyclic" : naturalLoopControlFlow ? "natural-loop" : dispatch ? "dispatcher" : "sir-regions";
  const localDispatchers = normalControlFlow?.localDispatcherCount ?? (protectedFlow === null ? 0 :
    protectedFlow.flow.localDispatcherCount + (protectedFlow.retained?.size ?? 0) + [...protectedFlow.regions.values()].reduce((count, region) =>
      count + region.body.localDispatcherCount + region.handler.localDispatcherCount, 0) +
      [...(protectedFlow.iterators?.values()??[])].reduce((count,iterator)=>count+iterator.body.localDispatcherCount,0));
  if (!regionRecovery && strategy === "dispatcher" && !rejected.some(reason => reason.startsWith("natural-loop-"))) onReject("natural-loop-proof");
  const unstructured = strategy === "dispatcher" ? plan.transfers.filter(transfer =>
    transfer.kind === "unclassified" || transfer.kind === "exception" || transfer.kind === "resume") : [];
  const controlFlow: ControlFlowSummary = { strategy, localDispatchers, rejected,
    ...(regionRecovery && protectedFlow ? { reductions: protectedFlow.trace } : {}),
    ...(strategy === "dispatcher" ? { unstructuredTransferCount: unstructured.length,
      unstructuredTransfers: unstructured.slice(0, 32).map(transfer => transfer.edgeId) } : {}) };
  const reachableBlockIds = reachableFunctionBlocks(fn, asyncProtocol.branchOverridesByBlockId, implicitAsyncRejection.exceptionEdgeIds);
  const ownedEdges = fn.edges.filter(edge => reachableBlockIds.has(edge.fromBlockId) && reachableBlockIds.has(edge.toBlockId) &&
    !implicitAsyncRejection.exceptionEdgeIds.has(edge.edgeId) &&
    (!selectedEdges.has(edge.fromBlockId) || selectedEdges.get(edge.fromBlockId) === edge.edgeId));
  const ownedEdgeIds = new Set(ownedEdges.map(edge => edge.edgeId));
  return { functionId: fn.functionId, graphRevision: fn.graphRevision,
    normalControlFlow, protectedFlow, acyclicControlFlow, naturalLoopControlFlow, dispatch, controlFlow,
    asyncProtocol, implicitAsyncRejection,
    reachableBlockIds, ownership: { blockIds: [...reachableBlockIds].sort(compareText),
      edgeIds: [...ownedEdgeIds].sort(compareText),
      copyEdgeIds: plan.edgeCopies.filter(copy => ownedEdgeIds.has(copy.edgeId)).map(copy => copy.edgeId),
      acyclicExpansion: acyclicControlFlow ? { expandedBlocks: acyclicControlFlow.expandedBlockCount,
        limit: Math.max(256, reachableBlockIds.size * 8) } : null } };
}
