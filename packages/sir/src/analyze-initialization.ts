import type { SirFunction } from "./model.js";
import { assertEnvironmentRevision, exceptionTransferKind, type EnvironmentFacts } from "./environment-model.js";

export type InitializationState = "uninitialized" | "initialized" | "maybe";
export interface InitializationFacts {
  readonly functionId: string;
  readonly graphRevision: number;
  readonly loads: ReadonlyMap<string, InitializationState>;
  readonly atOperation: ReadonlyMap<string, ReadonlyMap<string, InitializationState>>;
}

/** Definite slot initialization at each read, including exceptional predecessors. */
export function analyzeInitialization(fn: SirFunction, environment: EnvironmentFacts,
  options: { readonly stableCells?: ReadonlySet<string>; readonly entry?: ReadonlyMap<string, InitializationState>;
    readonly recordOperationIds?: ReadonlySet<string> } = {}): InitializationFacts {
  assertEnvironmentRevision(environment, fn);
  const operations = new Map(fn.operations.map(op => [op.operationId, op]));
  const accesses = new Map(environment.accesses.map(access => [access.operationId, access]));
  const sites = new Map(environment.sites.map(site => [site.operationId, site]));
  const edges = new Map(fn.edges.map(edge => [edge.edgeId, edge]));
  const blocks = new Map(fn.blocks.map(block => [block.blockId, block]));
  const incoming = new Map<string, Map<string, InitializationState>>();
  const queue: string[] = [];
  const pending = new Set<string>();
  const loads = new Map<string, InitializationState>();
  const atOperation = new Map<string, ReadonlyMap<string, InitializationState>>();
  const cell = (site: string, slot: number) => `${site}:slot:${slot}`;
  const merge = (a: InitializationState, b: InitializationState): InitializationState => a === b ? a : "maybe";
  const enqueue = (id: string, state: ReadonlyMap<string, InitializationState>) => {
    const previous = incoming.get(id);
    const next = previous === undefined ? new Map(state) : new Map([...new Set([...previous.keys(), ...state.keys()])]
      .map(key => [key, merge(previous.get(key) ?? "maybe", state.get(key) ?? "maybe")]));
    if (previous && JSON.stringify([...previous].sort()) === JSON.stringify([...next].sort())) return;
    incoming.set(id, next);
    if (!pending.has(id)) { pending.add(id); queue.push(id); }
  };
  const nonHole = createNonHolePredicate(fn);
  if (fn.entryBlockId !== null) enqueue(fn.entryBlockId, options.entry ?? new Map());
  let steps = 0;
  while (queue.length && steps++ < Math.max(256, fn.blocks.length * 64)) {
    const id = queue.shift()!; pending.delete(id);
    const block = blocks.get(id)!;
    const state = new Map(incoming.get(id)!);
    // A range's conservative exception coverage is not itself a throw site.
    // Use the same operation-level boundary as environment propagation.
    for (const operationId of block.operationIds) {
      const op = operations.get(operationId)!;
      if (!options.recordOperationIds || options.recordOperationIds.has(operationId)) atOperation.set(operationId, new Map(state));
      // A callback can change a captured slot before returning or throwing.
      if (op.effects.mayInvokeUserCode || op.effects.maySuspend || op.semanticStatus !== "lowered")
        for (const key of state.keys()) if (!options.stableCells?.has(key)) state.set(key, "maybe");
      const transfer = exceptionTransferKind(op);
      if (transfer !== "none")
        for (const edgeId of block.successorEdgeIds) {
          const edge = edges.get(edgeId)!;
          if (edge.kind === "exception") enqueue(edge.toBlockId, transfer === "known" ? state : new Map());
        }
      const site = sites.get(operationId);
      if (site) for (const access of environment.accesses)
        if (access.siteId === site.siteId) state.set(cell(site.siteId, access.slot), "uninitialized");
      const access = accesses.get(operationId);
      if (access?.siteId) {
        const key = cell(access.siteId, access.slot);
        if (access.kind === "load") loads.set(operationId, state.get(key) ?? "maybe");
        else {
          const value = op.operandValueIds[op.operandRoles.indexOf("value")];
          state.set(key, value && nonHole(value) ? "initialized" : "maybe");
        }
      }
    }
    for (const edgeId of block.successorEdgeIds) {
      const edge = edges.get(edgeId)!;
      if (edge.kind === "exception") continue;
      // A verified async consumer removes protocol resume edges. Other resumes
      // must still discard facts unless their slots are proven never reset to hole.
      enqueue(edge.toBlockId, edge.kind === "resume" ? new Map([...state].filter(([key]) => options.stableCells?.has(key))) : state);
    }
  }
  if (queue.length) { loads.clear(); atOperation.clear(); }
  return { functionId: fn.functionId, graphRevision: fn.graphRevision, loads, atOperation };
}

/** Private VM holes arise from lexical/module reads, never ordinary JS calls. */
export function createNonHolePredicate(fn: SirFunction): (id: string) => boolean {
  const definitions = new Map(fn.operations.flatMap(op => op.resultValueIds.map(id => [id, op] as const)));
  const nonHole = (id: string, seen = new Set<string>()): boolean => {
    if (seen.has(id)) return false;
    const op = definitions.get(id);
    if (!op) return false;
    if (op.kind === "Literal.Hole") return false;
    if (op.kind.startsWith("Literal.") || op.kind.startsWith("Definition.")) return true;
    if (op.kind !== "Core.Move" && op.kind !== "Core.Phi") {
      // Successful ordinary expressions cannot manufacture the VM's private hole.
      // Lexical/module reads and unsupported operations can still carry that sentinel.
      return op.semanticStatus === "lowered" && !op.kind.startsWith("Binding.") &&
        !op.kind.startsWith("Generator.") && !op.kind.startsWith("Environment.");
    }
    return op.operandValueIds.length > 0 && op.operandValueIds.every(value => nonHole(value, new Set([...seen, id])));
  };
  return nonHole;
}
