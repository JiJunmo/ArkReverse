import * as ts from "typescript";
import type { AstFunctionPlan, SirFunction } from "@arkreverse/sir";
import type { FunctionBindingFacts } from "@arkreverse/recover";

export interface JavaScriptNodeEvidence {
  readonly functionEntityKey: string;
  readonly operationIds: readonly string[];
  readonly originSetIds: readonly string[];
  readonly bindingIds: readonly string[];
  readonly cellIds: readonly string[];
}

/** Unit-lifetime side table. No compiler nodes or this table cross the persistence boundary. */
export class JavaScriptSourceOrigins {
  private readonly nodes = new WeakMap<ts.Node, JavaScriptNodeEvidence[]>();
  recorder(fn: SirFunction, plan: AstFunctionPlan, semantic?: FunctionBindingFacts) {
    const operations = new Map(fn.operations.map(op => [op.operationId, op]));
    const bindings = new Map(plan.bindings.flatMap(binding => binding.valueId ? [[binding.valueId, binding.bindingId]] : []));
    return (node: ts.Node, operationIds: readonly string[], bindingIds: readonly string[] = []): void => {
      if (!fn.rawFunctionEntityKey || !operationIds.length) return;
      const ids = [...new Set(operationIds)].filter(id => operations.has(id));
      const cells = ids.flatMap(id => {
        const read = semantic?.reads.get(id), write = semantic?.writes.get(id);
        return write ? [{ bindingId: write.bindingId, cellId: write.cellId }] :
          read?.kind === "identifier" && read.bindingId && read.cellId ? [{ bindingId: read.bindingId, cellId: read.cellId }] : [];
      });
      this.nodes.set(node, [...this.nodes.get(node) ?? [], { functionEntityKey: fn.rawFunctionEntityKey,
        operationIds: ids, originSetIds: [...new Set(ids.flatMap(id => operations.get(id)!.originSetIds))],
        cellIds: [...new Set(cells.map(cell => cell.cellId))],
        bindingIds: [...new Set([...bindingIds, ...cells.map(cell => cell.bindingId), ...ids.flatMap(id => operations.get(id)!.resultValueIds
          .flatMap(value => bindings.has(value) ? [bindings.get(value)!] : []))])] }]);
    };
  }
  get(node: ts.Node): readonly JavaScriptNodeEvidence[] {
    const evidence: JavaScriptNodeEvidence[] = [], seen = new Set<ts.Node>();
    let current = node;
    while (!seen.has(current)) {
      seen.add(current); evidence.push(...this.nodes.get(current) ?? []);
      const original = (current as ts.Node & { original?: ts.Node }).original;
      if (!original) break;
      current = original;
    }
    return evidence;
  }
}
