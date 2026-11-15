import type { SirFunction, SirOperation } from "./model.js";
import { exceptionTransferKind, type EnvironmentFacts, type EnvironmentSite, type EnvironmentStack } from "./environment-model.js";

const MAX_STACKS = 8;
const MAX_DEPTH = 64;
const key = (stack: EnvironmentStack) => stack === null ? "unknown" : JSON.stringify(stack);
export function mergeEnvironmentStacks(values: readonly EnvironmentStack[]): readonly EnvironmentStack[] {
  if (values.some(value => value === null)) return [null];
  const unique = new Map(values.map(value => [key(value), value]));
  return unique.size > MAX_STACKS ? [null] : [...unique.values()].sort((a, b) => key(a).localeCompare(key(b)));
}

/** Normal and exceptional successors receive the state at the actual operation. */
export function analyzeEnvironments(fn: SirFunction, inherited: readonly EnvironmentStack[] = [null],
  resumeFromSuspend: ReadonlyMap<string, string> = new Map()): EnvironmentFacts {
  const operations = new Map(fn.operations.map(op => [op.operationId, op]));
  const sites: EnvironmentSite[] = fn.operations.filter(op => op.kind === "Environment.Push").map(op => ({
    siteId: `${fn.functionId}:environment:${op.operationId}`, functionId: fn.functionId,
    operationId: op.operationId, blockId: op.blockId,
    slotCount: Number(op.immediates.find(value => value.index === 0)?.value ?? -1),
  }));
  const sitesByOperation = new Map(sites.map(site => [site.operationId, site]));
  const resumeBlocks = new Map<string, Set<string>>();
  for (const [resume, suspend] of resumeFromSuspend) {
    const block = operations.get(resume)?.blockId;
    if (block) { const blocks = resumeBlocks.get(suspend) ?? new Set<string>(); blocks.add(block); resumeBlocks.set(suspend, blocks); }
  }
  const blocks = new Map(fn.blocks.map(block => [block.blockId, block]));
  const edges = new Map(fn.edges.map(edge => [edge.edgeId, edge]));
  const incoming = new Map<string, readonly EnvironmentStack[]>();
  const atOperation = new Map<string, readonly EnvironmentStack[]>();
  const queue: string[] = [];
  const pending = new Set<string>();
  const diagnostics = new Map<string, { operationId: string | null; code: string }>();
  const enqueue = (id: string, stacks: readonly EnvironmentStack[]) => {
    const before = incoming.get(id) ?? [];
    const after = mergeEnvironmentStacks([...before, ...stacks]);
    if (JSON.stringify(before) === JSON.stringify(after)) return;
    incoming.set(id, after);
    if (!pending.has(id)) { pending.add(id); queue.push(id); }
  };
  if (fn.entryBlockId !== null) enqueue(fn.entryBlockId, mergeEnvironmentStacks(inherited));
  let steps = 0;
  const budget = Math.max(256, fn.blocks.length * 64);
  while (queue.length && steps++ < budget) {
    const blockId = queue.shift()!; pending.delete(blockId);
    const block = blocks.get(blockId);
    if (!block) continue;
    let stacks = incoming.get(blockId)!;
    const exceptional = block.successorEdgeIds.map(id => edges.get(id)!).filter(edge => edge.kind === "exception");
    // Exception ranges also cover non-throwing instructions. Such coverage is
    // not an executable predecessor and must not poison the handler's facts.
    for (const id of block.operationIds) {
      const op = operations.get(id)!;
      if (op.kind === "Generator.Resume") {
        const suspend = resumeFromSuspend.get(id);
        stacks = suspend ? atOperation.get(suspend) ?? [null] : [null];
        if (!suspend || stacks.some(stack => stack === null)) diagnostics.set(id,
          { operationId: id, code: "RESUME_ENVIRONMENT_UNKNOWN" });
        else diagnostics.delete(id);
      }
      const previous = atOperation.get(id);
      atOperation.set(id, stacks);
      if (JSON.stringify(previous) !== JSON.stringify(stacks)) for (const target of resumeBlocks.get(id) ?? []) {
        if (target !== blockId && incoming.has(target) && !pending.has(target)) { pending.add(target); queue.push(target); }
      }
      const transfer = exceptionTransferKind(op);
      if (transfer !== "none")
        for (const edge of exceptional) enqueue(edge.toBlockId, transfer === "known" ? stacks : [null]);
      const site = sitesByOperation.get(id);
      if (site) stacks = mergeEnvironmentStacks(stacks.map(stack =>
        (stack?.length ?? 0) >= MAX_DEPTH || site.slotCount < 0 ? null :
          [...stack ?? ["unknown-environment"], site.siteId]));
      else if (op.kind === "Environment.Pop")
        stacks = mergeEnvironmentStacks(stacks.map(stack => stack?.length ? stack.slice(0, -1) : null));
      else if (op.kind === "Generator.Suspend" || op.kind.startsWith("Generator.") &&
          op.kind !== "Generator.Resume" && !(op.kind === "Generator.GetResumeMode" && resumeFromSuspend.size))
        stacks = [null];
    }
    for (const id of block.successorEdgeIds) {
      const edge = edges.get(id)!;
      if (edge.kind === "exception") continue;
      enqueue(edge.toBlockId, edge.kind === "resume" ? [null] : stacks);
    }
  }
  if (queue.length) {
    // Incomplete propagation cannot justify any substitution, including earlier visits.
    for (const op of fn.operations) atOperation.set(op.operationId, [null]);
    diagnostics.set("budget", { operationId: null, code: "ENVIRONMENT_ANALYSIS_BUDGET" });
  }
  const accesses = fn.operations.filter(op => ["Binding.LexicalLoad", "Binding.LexicalStore"].includes(op.kind)).map(op => {
    const level = immediate(op, 0), slot = immediate(op, 1);
    const stacks = atOperation.get(op.operationId) ?? [null];
    const candidates = stacks.map(stack => {
      const site = stack?.[stack.length - level - 1];
      return site === "unknown-environment" ? null : site ?? null;
    });
    const siteId = level >= 0 && slot >= 0 && candidates.length && candidates[0] !== null &&
      candidates.every(candidate => candidate === candidates[0]) ? candidates[0]! : null;
    if (siteId === null) diagnostics.set(op.operationId, {
      operationId: op.operationId, code: "ENVIRONMENT_JOIN_AMBIGUOUS",
    });
    return { operationId: op.operationId, siteId, slot,
      kind: op.kind === "Binding.LexicalLoad" ? "load" as const : "store" as const };
  });
  return { functionId: fn.functionId, graphRevision: fn.graphRevision, sites, atOperation, accesses,
    diagnostics: [...diagnostics.values()] };
}

function immediate(op: SirOperation, index: number): number {
  const value = Number(op.immediates.find(item => item.index === index)?.value ?? -1);
  return Number.isSafeInteger(value) && value >= 0 ? value : -1;
}
