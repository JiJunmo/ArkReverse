import * as ts from "typescript";
import type { NormalRegionItem, NormalRegionPlan, ProtectedRegionPlan, SirOperation } from "@arkreverse/sir";

/** Rendering only: all region boundaries and bounded duplication have already been proved. */
export function emitNormalControlFlow(plan: NormalRegionPlan, callbacks: {
  operations(blockId: string): readonly SirOperation[];
  emitOperation(operation: SirOperation): ts.Statement[];
  emitCopies(edgeId: string): ts.Statement[];
  conditionFor(operation: SirOperation, trueSide: boolean): { expression: ts.Expression; ids: string[] };
  record(statement: ts.Statement, ids: readonly string[]): ts.Statement;
  usedNames: ReadonlySet<string>;
  protectedFlow: ProtectedRegionPlan | null;
  nameByValue: ReadonlyMap<string, string>;
  catchRoutes(edgeIds: readonly string[]): readonly { edgeId: string; blocks: readonly string[] }[];
}): ts.Statement[] {
  const f = ts.factory, names = new Map<string, string>(), states = new Map<string, string>();
  const stateNumbers = new Map<string, ReadonlyMap<string, number>>();
  const used = new Set(callbacks.usedNames);
  const fresh = (base: string) => {
    let name = base, serial = 0;
    while (used.has(name)) name = `${base}_${++serial}`;
    used.add(name); return name;
  };
  const label = (id: string) => {
    if (!names.has(id)) names.set(id, fresh(`__ark_${id}`));
    return f.createIdentifier(names.get(id)!);
  };
  const state = (id: string) => {
    if (!states.has(id)) states.set(id, fresh(`__ark_regionState_${id}`));
    return f.createIdentifier(states.get(id)!);
  };
  interface CatchRoute { name: string; index: number }
  const emit = (items: readonly NormalRegionItem[], routes: ReadonlyMap<string, CatchRoute> = new Map()): ts.Statement[] => items.flatMap(item => {
    switch (item.kind) {
      case "block": {
        const protectedRegion = callbacks.protectedFlow?.regions.get(item.blockId);
        if (protectedRegion) {
          const error = f.createIdentifier(fresh("__ark_regionError"));
          const caught = f.createIdentifier(callbacks.nameByValue.get(protectedRegion.catchValueId)!);
          const transfers = callbacks.catchRoutes(protectedRegion.catchEdgeIds);
          const localRoutes = new Map(routes);
          const prefix: ts.Statement[] = [];
          let copies: ts.Statement[];
          if (transfers.length === 1) copies = callbacks.emitCopies(transfers[0]!.edgeId);
          else {
            const name = fresh("__ark_catchRoute");
            prefix.push(f.createVariableStatement(undefined, f.createVariableDeclarationList([
              f.createVariableDeclaration(name, undefined, undefined, undefined),
            ], ts.NodeFlags.Let)));
            transfers.forEach((transfer, index) => transfer.blocks.forEach(block => localRoutes.set(block, { name, index })));
            copies = [f.createSwitchStatement(f.createIdentifier(name), f.createCaseBlock(transfers.map((transfer, index) =>
              f.createCaseClause(f.createNumericLiteral(index), [...callbacks.emitCopies(transfer.edgeId), f.createBreakStatement()]))))];
          }
          return [...prefix, f.createTryStatement(f.createBlock(emit(protectedRegion.body.items, localRoutes), true),
            f.createCatchClause(f.createVariableDeclaration(error), f.createBlock([
              f.createExpressionStatement(f.createAssignment(caught, error)),
              ...copies, ...emit(protectedRegion.handler.items, routes),
            ], true)), undefined)];
        }
        if (callbacks.protectedFlow?.syntheticBlocks.has(item.blockId)) return [];
        const route = routes.get(item.blockId);
        const prefix = route ? [f.createExpressionStatement(f.createAssignment(f.createIdentifier(route.name), f.createNumericLiteral(route.index)))] : [];
        return [...prefix, ...callbacks.operations(item.blockId).flatMap(callbacks.emitOperation)];
      }
      case "copies": return callbacks.emitCopies(item.edgeId);
      case "if": {
        const control = callbacks.operations(item.blockId).find(op => op.kind === "Control.If")!;
        const condition = callbacks.conditionFor(control, true);
        return [callbacks.record(f.createIfStatement(condition.expression, f.createBlock(emit(item.yes, routes), true),
          f.createBlock(emit(item.no, routes), true)), condition.ids)];
      }
      case "loop": return [f.createLabeledStatement(label(item.regionId), f.createWhileStatement(f.createTrue(), f.createBlock(emit(item.body, routes), true)))];
      case "break": return [f.createBreakStatement(label(item.regionId))];
      case "continue": return [f.createContinueStatement(label(item.regionId))];
      case "state": return [f.createExpressionStatement(f.createAssignment(state(item.regionId), f.createNumericLiteral(stateNumbers.get(item.regionId)!.get(item.blockId)!))),
        f.createContinueStatement(label(item.regionId))];
      case "dispatch": {
        const indexes = new Map(item.cases.map((entry, i) => [entry.blockId, i])); stateNumbers.set(item.regionId, indexes);
        const declaration = f.createVariableStatement(undefined, f.createVariableDeclarationList([
          f.createVariableDeclaration(state(item.regionId), undefined, undefined, f.createNumericLiteral(indexes.get(item.entryBlockId)!)),
        ], ts.NodeFlags.Let));
        ts.addSyntheticLeadingComment(declaration, ts.SyntaxKind.SingleLineCommentTrivia,
          ' 未结构化的局部循环；此区域保留控制流分派。', true);
        return [declaration, f.createLabeledStatement(label(item.regionId), f.createWhileStatement(f.createTrue(),
        f.createBlock([f.createSwitchStatement(state(item.regionId), f.createCaseBlock(item.cases.map(entry =>
          f.createCaseClause(f.createNumericLiteral(indexes.get(entry.blockId)!), [f.createBlock(emit(entry.body, routes), true)]))))], true)))];
      }
    }
  });
  return emit(plan.items);
}
