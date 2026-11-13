import * as ts from "typescript";

/** Structural bridge supplied by application; source has no dependency on SIR or printer. */
export interface ReadableNodeOrigins {
  get(node: ts.Node): readonly { readonly functionEntityKey: string; readonly operationIds: readonly string[];
    readonly originSetIds: readonly string[]; readonly bindingIds: readonly string[]; readonly cellIds: readonly string[] }[];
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
}
const rewrittenFrom = new WeakMap<ts.Node, Set<ts.Node>>();
/** Keep a rewrite edge even when the replacement is an existing child. No source-position fiction. */
export function retainRewriteOrigins(input: ts.Node, output: ts.VisitResult<ts.Node | undefined>): ts.VisitResult<ts.Node | undefined> {
  const nodes: readonly ts.Node[] = !output ? [] : Array.isArray(output) ? output : [output as ts.Node];
  for (const node of nodes) {
    if (node === input) continue;
    const sources = rewrittenFrom.get(node) ?? new Set(); sources.add(input); rewrittenFrom.set(node, sources);
  }
  return output;
}
export function readableNodeEvidence(node: ts.Node, origins: ReadableNodeOrigins): ReturnType<ReadableNodeOrigins["get"]> {
  const seen = new Set<ts.Node>(), pending = [node], result: ReturnType<ReadableNodeOrigins["get"]>[number][] = [];
  while (pending.length) {
    const current = pending.pop()!;
    if (seen.has(current)) continue;
    seen.add(current); result.push(...origins.get(current));
    const original = (current as ts.Node & { original?: ts.Node }).original;
    if (original) pending.push(original);
    pending.push(...rewrittenFrom.get(current) ?? []);
  }
  return result;
}
