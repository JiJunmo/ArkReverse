import * as ts from "typescript";
import type { AstFunctionPlan, SirFunction } from "@arkreverse/sir";
import type { FunctionBindingFacts } from "@arkreverse/recover";

export interface JavaScriptNodeSemanticFacts {
  readonly mayThrow: boolean;
  readonly mayInvokeUserCode: boolean;
  readonly dependsOnThisOrHomeObject: boolean;
  /** Uniform exception handler target across all operations on this node, or null if mixed/unknown. */
  readonly exceptionDomain: string | null;
  /** True only when SIR/Recover proved initialization for lexical/guard operations on this node. */
  readonly initializedProven: boolean;
}

export interface JavaScriptNodeEvidence {
  readonly functionEntityKey: string;
  readonly operationIds: readonly string[];
  readonly originSetIds: readonly string[];
  readonly bindingIds: readonly string[];
  readonly cellIds: readonly string[];
  readonly semanticFacts?: JavaScriptNodeSemanticFacts;
}

/** Unit-lifetime side table. No compiler nodes or this table cross the persistence boundary. */
export class JavaScriptSourceOrigins {
  private readonly nodes = new WeakMap<ts.Node, JavaScriptNodeEvidence[]>();
  private readonly declarations = new Map<string, ts.Node>();

  declarationAnchor(entityKey: string): ts.Node {
    const existing = this.declarations.get(entityKey);
    if (existing) return existing;
    const anchor = ts.factory.createEmptyStatement();
    this.declarations.set(entityKey, anchor);
    return anchor;
  }

  declaration(entityKey: string): readonly JavaScriptNodeEvidence[] {
    const anchor = this.declarations.get(entityKey);
    return anchor ? this.get(anchor) : [];
  }
  recorder(fn: SirFunction, plan: AstFunctionPlan, semantic?: FunctionBindingFacts) {
    const operations = new Map(fn.operations.map(op => [op.operationId, op]));
    const bindings = new Map(plan.bindings.flatMap(binding => binding.valueId ? [[binding.valueId, binding.bindingId]] : []));
    const exceptionTargetsByBlock = new Map<string, Set<string>>();
    for (const edge of fn.edges) {
      if (edge.kind !== "exception") continue;
      const targets = exceptionTargetsByBlock.get(edge.fromBlockId) ?? new Set<string>();
      targets.add(edge.toBlockId);
      exceptionTargetsByBlock.set(edge.fromBlockId, targets);
    }
    const exceptionRegionsByBlock = new Map<string, number[]>();
    fn.exceptionRegions?.forEach((region, index) => {
      for (const blockId of region.protectedBlockIds) {
        const regions = exceptionRegionsByBlock.get(blockId) ?? [];
        regions.push(index);
        exceptionRegionsByBlock.set(blockId, regions);
      }
    });
    const exceptionDomainOf = (blockId: string): string => {
      const targets = exceptionTargetsByBlock.get(blockId);
      const regions = exceptionRegionsByBlock.get(blockId);
      return regions?.length || targets?.size
        ? JSON.stringify([regions ?? [], [...targets ?? []].sort()])
        : "";
    };
    const funcObjValueId = fn.parameterValueIds[0];
    const thisValueId = fn.parameterValueIds[2];
    return (node: ts.Node, operationIds: readonly string[], bindingIds: readonly string[] = [], semanticOperationIds?: readonly string[]): void => {
      if (!fn.rawFunctionEntityKey || !operationIds.length) return;
      const ids = [...new Set(operationIds)].filter(id => operations.has(id));
      if (!ids.length) return;
      const ops = ids.map(id => operations.get(id)!);
      const semIds = semanticOperationIds ? [...new Set(semanticOperationIds)].filter(id => operations.has(id)) : ids;
      const semOps = semIds.length ? semIds.map(id => operations.get(id)!) : ops;
      const semanticBindings = ids.flatMap(id => {
        const read = semantic?.reads.get(id), write = semantic?.writes.get(id);
        return write ? [{ bindingId: write.bindingId, cellId: write.cellId }] :
          read?.kind === "identifier" && read.bindingId ? [{ bindingId: read.bindingId, cellId: read.cellId }] : [];
      });
      const domains = new Set(semOps.map(op => exceptionDomainOf(op.blockId)));
      const hasLexicalOrGuard = semOps.some(op => op.kind === "Guard.DefinedLexical" || op.kind === "Binding.LexicalLoad");
      const initializedProven = semantic !== undefined && hasLexicalOrGuard && semOps.every(op => {
        if (op.kind === "Guard.DefinedLexical") return semantic.initializedGuards.has(op.operationId);
        if (op.kind === "Binding.LexicalLoad") {
          return semantic.reads.has(op.operationId) && semantic.initialization.loads.get(op.operationId) === "initialized";
        }
        return true;
      });
      const semanticFacts: JavaScriptNodeSemanticFacts = {
        mayThrow: semOps.some(op => op.effects.mayThrow),
        mayInvokeUserCode: semOps.some(op => op.effects.mayInvokeUserCode),
        dependsOnThisOrHomeObject: semOps.some(op =>
          op.kind.includes("Super") ||
          op.operandValueIds.some(v => (funcObjValueId !== undefined && v === funcObjValueId) || (thisValueId !== undefined && v === thisValueId))),
        exceptionDomain: domains.size === 1 ? [...domains][0]! : null,
        initializedProven,
      };
      this.nodes.set(node, [...this.nodes.get(node) ?? [], {
        functionEntityKey: fn.rawFunctionEntityKey,
        operationIds: ids,
        originSetIds: [...new Set(ops.flatMap(op => op.originSetIds))],
        cellIds: [...new Set(semanticBindings.flatMap(binding => binding.cellId ? [binding.cellId] : []))],
        bindingIds: [...new Set([...bindingIds, ...semanticBindings.map(binding => binding.bindingId), ...ops.flatMap(op => op.resultValueIds
          .flatMap(value => bindings.has(value) ? [bindings.get(value)!] : []))])],
        semanticFacts,
      }]);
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
