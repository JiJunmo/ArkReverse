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
  value(valueId: string): ts.Expression;
  hasValue(valueId: string): boolean;
  retained(entry:string,exit:string|undefined,blocks:readonly string[]):ts.Statement[];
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
  const preserveReturns = (statements: readonly ts.Statement[], skips: readonly string[], ids: readonly string[]): ts.Statement[] => statements.flatMap(statement => {
    if (!skips.length || !ts.isReturnStatement(statement)) return [statement];
    // Evaluate the return value before marking any epilogue bypass. Evaluation
    // may throw; the original cleanup must still receive that exception.
    const value = statement.expression ? f.createIdentifier(fresh('__ark_returnValue')) : undefined;
    return [...(value ? [callbacks.record(f.createVariableStatement(undefined, f.createVariableDeclarationList([
      f.createVariableDeclaration(f.createIdentifier(value.text),undefined,undefined,statement.expression!)],ts.NodeFlags.Const)),ids)] : []),
      ...skips.map(name=>f.createExpressionStatement(f.createAssignment(f.createIdentifier(name),f.createTrue()))),
      callbacks.record(f.updateReturnStatement(statement,value),ids)];
  });
  const emit = (items: readonly NormalRegionItem[], routes: ReadonlyMap<string, CatchRoute> = new Map(), skips: readonly string[] = []): ts.Statement[] => items.flatMap(item => {
    switch (item.kind) {
      case "block": {
        const retained=callbacks.protectedFlow?.retained?.get(item.blockId);
        if(retained)return callbacks.retained(retained.entry,retained.exit,retained.blocks);
        const completion = callbacks.protectedFlow?.exitCompletions?.get(item.blockId);
        if (completion?.kind === "break") {
          const regionId = completion.targetRegionId;
          const iterator = callbacks.protectedFlow?.iterators?.get(regionId);
          if (!iterator) throw new Error(`Missing iterator region for exit ${item.blockId}`);
          const transfer=iterator.transferBlocks?.get(item.blockId);
          if (iterator.breakBlockId !== item.blockId && !transfer)
            throw new Error(`Missing transfer route for iterator exit ${item.blockId}`);
          return [f.createExpressionStatement(f.createAssignment(state(regionId), iterator.transferBlocks?.size?
            f.createNumericLiteral(transfer?.code??1):f.createFalse())), f.createBreakStatement(label(regionId))];
        }
        const iterator = callbacks.protectedFlow?.iterators?.get(item.blockId);
        if (iterator) {
          const candidate = iterator.candidate;
          const name = callbacks.nameByValue.get(candidate.iterationValueId)!;
          const itemName=f.createIdentifier(fresh('__ark_item'));
          const body = [f.createExpressionStatement(f.createAssignment(f.createIdentifier(name),itemName)),
            ...callbacks.emitCopies(candidate.entryEdgeId), ...emit(iterator.body.items, routes, skips)];
          const loop = f.createForOfStatement(undefined, f.createVariableDeclarationList([
            f.createVariableDeclaration(f.createIdentifier(itemName.text),undefined,undefined,undefined)],ts.NodeFlags.Const), callbacks.value(candidate.iterableValueId), f.createBlock(body, true));
          const done = callbacks.emitCopies(candidate.doneEdgeId);
          return iterator.breakBlockId||iterator.transferBlocks?.size ? [f.createVariableStatement(undefined, f.createVariableDeclarationList([
            f.createVariableDeclaration(state(item.blockId),undefined,undefined,iterator.transferBlocks?.size?f.createNumericLiteral(0):f.createTrue())],ts.NodeFlags.Let)),
            callbacks.record(f.createLabeledStatement(label(item.blockId),loop),candidate.protocolOperationIds),
            f.createIfStatement(iterator.transferBlocks?.size?f.createBinaryExpression(state(item.blockId),ts.SyntaxKind.EqualsEqualsEqualsToken,f.createNumericLiteral(0)):state(item.blockId), f.createBlock(done,true))] : [callbacks.record(loop, candidate.protocolOperationIds), ...done];
        }
        const protectedRegion = callbacks.protectedFlow?.regions.get(item.blockId);
        if (protectedRegion) {
          const error = f.createIdentifier(fresh("__ark_regionError"));
          const caught = f.createIdentifier(callbacks.nameByValue.get(protectedRegion.catchValueId)!);
          const transfers = callbacks.catchRoutes(protectedRegion.catchEdgeIds);
          const localRoutes = new Map(routes);
          const prefix: ts.Statement[] = [];
          let copies: ts.Statement[];
          if (transfers.length <= 1) copies = transfers.length ? callbacks.emitCopies(transfers[0]!.edgeId) : [];
          else {
            const name = fresh("__ark_catchRoute");
            prefix.push(f.createVariableStatement(undefined, f.createVariableDeclarationList([
              f.createVariableDeclaration(name, undefined, undefined, undefined),
            ], ts.NodeFlags.Let)));
            transfers.forEach((transfer, index) => transfer.blocks.forEach(block => localRoutes.set(block, { name, index })));
            copies = [f.createSwitchStatement(f.createIdentifier(name), f.createCaseBlock(transfers.map((transfer, index) =>
              f.createCaseClause(f.createNumericLiteral(index), [...callbacks.emitCopies(transfer.edgeId), f.createBreakStatement()]))))];
          }
          return [...prefix, f.createTryStatement(f.createBlock(emit(protectedRegion.body.items, localRoutes, skips), true),
            f.createCatchClause(f.createVariableDeclaration(f.createIdentifier(error.text)), f.createBlock([
              ...(callbacks.hasValue(protectedRegion.catchValueId) ? [f.createExpressionStatement(f.createAssignment(caught, error))] : []),
              ...copies, ...emit(protectedRegion.handler.items, routes, skips),
            ], true)), undefined)];
        }
        if (callbacks.protectedFlow?.syntheticBlocks.has(item.blockId)) {
          if (callbacks.protectedFlow.iteratorExitTests?.has(item.blockId)) return [];
          if (completion?.kind !== "normal") {
            throw new Error(`Unhandled synthetic exit block ${item.blockId} (${completion?.kind ?? "missing completion"})`);
          }
          return [];
        }
        const route = routes.get(item.blockId);
        const prefix = route ? [f.createExpressionStatement(f.createAssignment(f.createIdentifier(route.name), f.createNumericLiteral(route.index)))] : [];
        return [...prefix, ...callbacks.operations(item.blockId).flatMap(op=>preserveReturns(callbacks.emitOperation(op),skips,[op.operationId]))];
      }
      case "finally": {
        const skip=item.preserveReturnBypass?fresh('__ark_cleanupDone'):undefined;
        const inner=emit(item.body,routes,skip?[...skips,skip]:skips),cleanup=emit(item.cleanup,routes,skips);
        const last=inner.at(-1),original=last&&ts.isTryStatement(last)?last:undefined;
        if(!original?.catchClause)throw new Error('Missing recovered finally body');
        const variable=original.catchClause.variableDeclaration!;
        const name=variable.name;if(!ts.isIdentifier(name))throw new Error('Invalid finally catch');
        const handler=f.updateCatchClause(original.catchClause,variable,f.updateBlock(original.catchClause.block,
          [...original.catchClause.block.statements,f.createThrowStatement(f.createIdentifier(name.text))]));
        const declaration=skip?[f.createVariableStatement(undefined,f.createVariableDeclarationList([
          f.createVariableDeclaration(skip,undefined,undefined,f.createFalse())],ts.NodeFlags.Let))]:[];
        return [...declaration,...inner.slice(0,-1),callbacks.record(f.updateTryStatement(original,original.tryBlock,handler,
          f.createBlock(skip?[f.createIfStatement(f.createPrefixUnaryExpression(ts.SyntaxKind.ExclamationToken,f.createIdentifier(skip)),f.createBlock(cleanup,true))]:cleanup,true)),item.operationIds)];
      }
      case "copies": return callbacks.emitCopies(item.edgeId);
      case "if": {
        const selector=callbacks.protectedFlow?.iteratorExitTests?.get(item.blockId);
        const control = selector?undefined:callbacks.operations(item.blockId).find(op => op.kind === "Control.If")!;
        const condition = selector?{expression:f.createBinaryExpression(state(selector.iteratorRegionId),ts.SyntaxKind.EqualsEqualsEqualsToken,
          f.createNumericLiteral(selector.code)),ids:[]}:callbacks.conditionFor(control!, true);
        return [callbacks.record(f.createIfStatement(condition.expression, f.createBlock(emit(item.yes, routes, skips), true),
          f.createBlock(emit(item.no, routes, skips), true)), condition.ids)];
      }
      case "loop": return [f.createLabeledStatement(label(item.regionId), f.createWhileStatement(f.createTrue(), f.createBlock(emit(item.body, routes, skips), true)))];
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
          f.createCaseClause(f.createNumericLiteral(indexes.get(entry.blockId)!), [f.createBlock(emit(entry.body, routes, skips), true)]))))], true)))];
      }
    }
  });
  return emit(plan.items);
}
