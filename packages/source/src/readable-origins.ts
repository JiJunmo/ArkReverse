import * as ts from "typescript";

export interface ReadableNodeSemanticFacts {
  readonly mayThrow: boolean;
  readonly mayInvokeUserCode: boolean;
  readonly dependsOnThisOrHomeObject: boolean;
  /** Uniform exception handler target across all operations on this node, or null if mixed/invalidated. */
  readonly exceptionDomain: string | null;
  /** True only when SIR/Recover proved initialization and no invalidating rewrite occurred. */
  readonly initializedProven: boolean;
}

export type ReadableBindingKind =
  | "local"
  | "captured-cell"
  | "module-local-slot"
  | "external-import"
  | "hoisted-function"
  | "tdz-class";

export interface ReadableBindingIdentity {
  readonly name: string;
  readonly kind: ReadableBindingKind;
  readonly liveBinding: boolean;
  readonly readonly: boolean;
  readonly hasTdz: boolean;
  readonly hoisted: boolean;
  readonly initializedBeforeEntry?: boolean;
  readonly slotIndex?: number;
  readonly entityKey?: string;
}

/**
 * Explicit invalidation kind for AST rewrites:
 * - "equivalence": preserves all semantic facts (pure expression / condition equivalence).
 * - "relocate-across-block": moving a statement/expression across block or branch boundaries
 *   (invalidates control-flow-dependent initializedProven and exceptionDomain).
 * - "relocate-in-domain": changing position under the same enclosing exception
 *   handlers by construction (invalidates initializedProven).
 * - "mutate-write": modifying assignment target or adding a write
 *   (invalidates initializedProven).
 * - "copy-node": duplicating a node (inherits origins and intrinsic effects, but invalidates
 *   position-specific initializedProven so a copy cannot prove the original site).
 */
export type ReadableRewriteKind =
  | "equivalence"
  | "relocate-across-block"
  | "relocate-in-domain"
  | "mutate-write"
  | "copy-node";

export interface ReadableNodeEvidenceEntry {
  readonly functionEntityKey: string;
  readonly operationIds: readonly string[];
  readonly originSetIds: readonly string[];
  readonly bindingIds: readonly string[];
  readonly cellIds: readonly string[];
  readonly semanticFacts?: ReadableNodeSemanticFacts;
}

/** Structural bridge supplied by application; source has no dependency on SIR or printer. */
export interface ReadableNodeOrigins {
  get(node: ts.Node): readonly ReadableNodeEvidenceEntry[];
  declaration?(entityKey: string): readonly ReadableNodeEvidenceEntry[];
}
export interface ReadableOperationRange {
  readonly functionEntityKey: string;
  readonly operationIds: readonly string[];
  readonly originSetIds: readonly string[];
  readonly bindingIds: readonly string[];
  readonly cellIds: readonly string[];
  readonly start: number;
  readonly end: number;
  readonly precision: "region";
  /** The original operation now belongs to a separately emitted declaration. */
  readonly declaration?: true;
}
interface RewriteEdge {
  readonly from: ts.Node;
  readonly kind: ReadableRewriteKind;
}
const rewrittenEdges = new WeakMap<ts.Node, Map<ts.Node, ReadableRewriteKind>>();
const placementInvalidations = new WeakMap<ts.Node, { initialization: boolean; exceptionDomain: boolean }>();
const kindSeverity: Record<ReadableRewriteKind, number> = {
  "equivalence": 0,
  "copy-node": 1,
  "mutate-write": 2,
  "relocate-in-domain": 2,
  "relocate-across-block": 3,
};

/** Keep a rewrite edge and its invalidation kind even when the replacement is an existing child. */
export function retainRewriteOrigins(
  input: ts.Node,
  output: ts.VisitResult<ts.Node | undefined>,
  kind: ReadableRewriteKind = "equivalence",
): ts.VisitResult<ts.Node | undefined> {
  const nodes: readonly ts.Node[] = !output ? [] : Array.isArray(output) ? output : [output as ts.Node];
  for (const node of nodes) {
    if (kind !== "equivalence") {
      const previous = placementInvalidations.get(node);
      placementInvalidations.set(node, {
        initialization: true,
        exceptionDomain: kind === "relocate-across-block" || previous?.exceptionDomain === true,
      });
    }
    if (node === input) continue;
    const edges = rewrittenEdges.get(node) ?? new Map<ts.Node, ReadableRewriteKind>();
    const prev = edges.get(input);
    if (prev === undefined || kindSeverity[kind] > kindSeverity[prev]) {
      edges.set(input, kind);
    }
    rewrittenEdges.set(node, edges);
  }
  return output;
}

/** A reused subtree at a new control-flow location keeps its lineage only. */
export function invalidateReadablePlacement(node: ts.Node,
    kind: "relocate-across-block" | "relocate-in-domain" = "relocate-across-block"): void {
  retainRewriteOrigins(node, node, kind);
  if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
  ts.forEachChild(node, child => invalidateReadablePlacement(child, kind));
}

export function readableNodeEvidence(node: ts.Node, origins: ReadableNodeOrigins): readonly ReadableNodeEvidenceEntry[] {
  const seen = new Set<ts.Node>(), pending = [node], result: ReadableNodeEvidenceEntry[] = [];
  while (pending.length) {
    const current = pending.pop()!;
    if (seen.has(current)) continue;
    seen.add(current); result.push(...origins.get(current));
    const original = (current as ts.Node & { original?: ts.Node }).original;
    if (original) pending.push(original);
    const edges = rewrittenEdges.get(current);
    if (edges) for (const from of edges.keys()) pending.push(from);
  }
  return result;
}

/**
 * Resolves cross-layer SIR/Recover semantic facts attached to an AST node,
 * conservatively applying all rewrite invalidation edges along the rewrite chain.
 */
export function readableNodeSemanticFacts(
  node: ts.Node,
  origins: ReadableNodeOrigins | undefined,
): ReadableNodeSemanticFacts | undefined {
  if (!origins) return undefined;
  interface VisitState {
    readonly node: ts.Node;
    readonly invalidatedInit: boolean;
    readonly invalidatedExceptionDomain: boolean;
  }
  const visited = new Map<ts.Node, { invalidatedInit: boolean; invalidatedExceptionDomain: boolean }>();
  const work: VisitState[] = [{ node, invalidatedInit: false, invalidatedExceptionDomain: false }];
  let foundFacts = false;
  let mayThrow = false;
  let mayInvokeUserCode = false;
  let dependsOnThisOrHomeObject = false;
  let domainInvalidated = false;
  let initInvalidated = false;
  let allInitProven = true;
  const domains = new Set<string>();

  while (work.length) {
    const input = work.pop()!;
    const invalidation = placementInvalidations.get(input.node);
    const state: VisitState = {
      node: input.node,
      invalidatedInit: input.invalidatedInit || invalidation?.initialization === true,
      invalidatedExceptionDomain: input.invalidatedExceptionDomain || invalidation?.exceptionDomain === true,
    };
    const prev = visited.get(state.node);
    if (prev &&
        (!state.invalidatedInit || prev.invalidatedInit) &&
        (!state.invalidatedExceptionDomain || prev.invalidatedExceptionDomain)) {
      continue;
    }
    visited.set(state.node, {
      invalidatedInit: Boolean(prev?.invalidatedInit || state.invalidatedInit),
      invalidatedExceptionDomain: Boolean(prev?.invalidatedExceptionDomain || state.invalidatedExceptionDomain),
    });
    for (const entry of origins.get(state.node)) {
      if (!entry.semanticFacts) continue;
      foundFacts = true;
      mayThrow ||= entry.semanticFacts.mayThrow;
      mayInvokeUserCode ||= entry.semanticFacts.mayInvokeUserCode;
      dependsOnThisOrHomeObject ||= entry.semanticFacts.dependsOnThisOrHomeObject;
      if (state.invalidatedInit || !entry.semanticFacts.initializedProven) allInitProven = false;
      if (state.invalidatedInit) initInvalidated = true;
      if (state.invalidatedExceptionDomain || entry.semanticFacts.exceptionDomain === null) {
        domainInvalidated = true;
      } else {
        domains.add(entry.semanticFacts.exceptionDomain);
      }
    }
    const explicitEdges = rewrittenEdges.get(state.node);
    const step = (from: ts.Node, kind: ReadableRewriteKind): void => {
      work.push({
        node: from,
        invalidatedInit: state.invalidatedInit || kind !== "equivalence",
        invalidatedExceptionDomain: state.invalidatedExceptionDomain || kind === "relocate-across-block",
      });
    };
    if (explicitEdges) {
      for (const [from, kind] of explicitEdges) step(from, kind);
    }
    const original = (state.node as ts.Node & { original?: ts.Node }).original;
    if (original && original !== state.node && !explicitEdges?.has(original)) {
      step(original, "equivalence");
    }
  }
  if (!foundFacts) return undefined;
  return {
    mayThrow,
    mayInvokeUserCode,
    dependsOnThisOrHomeObject,
    exceptionDomain: domainInvalidated || domains.size !== 1 ? null : [...domains][0]!,
    initializedProven: !initInvalidated && allInitProven,
  };
}
