import { analyzeFunction, type SirFunction, type SirOperation, type SirProgramV1 } from '@arkreverse/sir';
import type { BindingFacts } from './bindings.js';
import type { RecoveryContextV1 } from './context.js';
import type { UnitCreationPlan } from './unit-creation-plan.js';
import { createCreationTargetResolver, roleValue } from './operation-utils.js';
import { valueOriginResolver } from './value-origin.js';

/** Plan runtime storage from its consumers, after placement decisions. A retained
 * creation may execute an original registered body, so it always keeps its
 * captured environment, even if another rendered body uses native bindings. */
export function planRuntimeEnvironments(programs: readonly SirProgramV1[], context: RecoveryContextV1,
  facts: BindingFacts, creations: UnitCreationPlan): BindingFacts {
  const functions = programs.flatMap(program => program.functions);
  const byKey = new Map(functions.flatMap(fn => fn.rawFunctionEntityKey ? [[fn.rawFunctionEntityKey, fn.functionId] as const] : []));
  const targetsFor = createCreationTargetResolver(context);
  const literals = new Map(context.literalArrays.map(buffer => [buffer.rawEntityKey, buffer]));
  const aliasedCells = new Map<string, string>();
  const declaredKeys = new Set([
    ...creations.declarations.map(d => d.targetKey),
    ...creations.moduleDeclarationSlots.values(),
  ]);
  const topDeclaredKeys = new Set(creations.declarations.map(d => d.targetKey));
  const staticInitKeys = creations.structuredStaticInitializerKeys ?? new Set<string>();
  const originsByFn = new Map<string, ReturnType<typeof valueOriginResolver>>();
  const originFor = (fn: SirFunction) => {
    let resolver = originsByFn.get(fn.functionId);
    if (!resolver) { resolver = valueOriginResolver(fn); originsByFn.set(fn.functionId, resolver); }
    return resolver;
  };
  for (const cell of facts.cells.filter(c => c.module)) {
    const writes: { fn: SirFunction; op: SirOperation }[] = [];
    for (const fn of functions) {
      const plan = facts.functions.get(fn.functionId)!;
      for (const op of fn.operations) {
        if (plan.writes.get(op.operationId)?.cellId === cell.cellId) writes.push({ fn, op });
      }
    }
    if (writes.length !== 1) continue;
    const { fn: writeFn, op: writeOp } = writes[0]!;
    if (!writeFn.rawFunctionEntityKey || !creations.initializers.includes(writeFn.rawFunctionEntityKey)) continue;
    const sourceOp = originFor(writeFn)(roleValue(writeOp, 'value'));
    const targetKey = sourceOp && ['Definition.Class', 'Definition.Function'].includes(sourceOp.kind) ?
      sourceOp.payload.values.find(v => v.kind === 'function')?.rawEntityKey : undefined;
    if (!targetKey || !declaredKeys.has(targetKey)) continue;
    if (!topDeclaredKeys.has(targetKey)) {
      const readInStaticInit = functions.some(fn =>
        fn.rawFunctionEntityKey !== null && staticInitKeys.has(fn.rawFunctionEntityKey) &&
        [...facts.functions.get(fn.functionId)!.reads.values()].some(read => read.kind === 'identifier' && read.cellId === cell.cellId));
      if (readInStaticInit) continue;
    }
    const cfg = analyzeFunction(writeFn);
    const domByBlock = new Map(cfg.blocks.map(b => [b.blockId, new Set(b.dominatorBlockIds)]));
    const writeBlock = writeFn.blocks.find(b => b.blockId === writeOp.blockId);
    const writeIdx = writeBlock?.operationIds.indexOf(writeOp.operationId) ?? -1;
    const writePlan = facts.functions.get(writeFn.functionId)!;
    const initializerReadsSafe = writeFn.operations.every(op => {
      const read = writePlan.reads.get(op.operationId);
      if (read?.kind !== 'identifier' || read.cellId !== cell.cellId) return true;
      if (op.blockId === writeOp.blockId) {
        const readIdx = writeBlock?.operationIds.indexOf(op.operationId) ?? -1;
        return writeIdx >= 0 && readIdx > writeIdx;
      }
      return domByBlock.get(op.blockId)?.has(writeOp.blockId) === true;
    });
    if (initializerReadsSafe) aliasedCells.set(cell.cellId, targetKey);
  }
  const elidedStoresByFn = new Map<string, Set<string>>();
  const extraInitializedGuardsByFn = new Map<string, Set<string>>();
  if (aliasedCells.size) {
    for (const fn of functions) {
      const plan = facts.functions.get(fn.functionId)!;
      const stores = new Set(plan.elidedLexicalStores);
      const guards = new Set(plan.initializedGuards);
      const origin = originFor(fn);
      for (const op of fn.operations) {
        const writeCell = plan.writes.get(op.operationId)?.cellId;
        if (writeCell && aliasedCells.has(writeCell)) stores.add(op.operationId);
        if (op.kind === 'Guard.DefinedLexical') {
          const loadOp = origin(roleValue(op, 'value'));
          const loadRead = loadOp && plan.reads.get(loadOp.operationId);
          const loadCell = loadRead?.kind === 'identifier' ? loadRead.cellId : undefined;
          if (loadCell && aliasedCells.has(loadCell)) guards.add(op.operationId);
        }
      }
      elidedStoresByFn.set(fn.functionId, stores);
      extraInitializedGuardsByFn.set(fn.functionId, guards);
    }
  }
  const required = new Set<string>();
  const ownersByChild = new Map<string, Set<string>>();
  const retained = new Set(creations.events.filter(event => event.mode === 'retain').map(event => event.operationId));
  const nativeModuleSlots = creations.initializedDeclarationSlots ?? new Set<number>();
  for (const fn of functions) {
    const plan = facts.functions.get(fn.functionId)!;
    const elidedStores = elidedStoresByFn.get(fn.functionId) ?? plan.elidedLexicalStores;
    const values = new Map(fn.values.map(value => [value.valueId, value]));
    for (const op of fn.operations) {
      const unresolvedLoad = op.kind === 'Binding.LexicalLoad' && !plan.reads.has(op.operationId);
      const unresolvedStore = op.kind === 'Binding.LexicalStore' && !plan.writes.has(op.operationId) && !elidedStores?.has(op.operationId);
      const observedFrame = ['Environment.Push','Environment.Pop'].includes(op.kind) &&
        op.resultValueIds.some(id => values.get(id)?.userOperationIds.length);
      const unknownProtocol = op.kind.startsWith('Generator.') && plan.protocol.reasons.length > 0;
      if (op.semanticStatus !== 'lowered' || unresolvedLoad || unresolvedStore || observedFrame ||
          unknownProtocol || retained.has(op.operationId)) required.add(fn.functionId);
      if (!['Definition.Class','Definition.Function','Definition.Method','Definition.ObjectFromBuffer'].includes(op.kind)) continue;
      if (op.kind === 'Definition.ObjectFromBuffer') {
        const key = op.payload.values.find(value => value.kind === 'literal-array')?.rawEntityKey;
        const buffer = key && literals.get(key);
        if (!buffer || buffer.status !== 'decoded' || buffer.objectProperties?.some(property =>
          property.kind === 'method' || property.kind === 'getter' || property.kind === 'setter')) required.add(fn.functionId);
      }
      const targets = targetsFor(op);
      if (!targets.length && op.kind !== 'Definition.ObjectFromBuffer') required.add(fn.functionId);
      for (const key of targets) {
        const target = byKey.get(key);
        if (!target) { required.add(fn.functionId); continue; }
        const parents = ownersByChild.get(target) ?? new Set<string>();
        parents.add(fn.functionId); ownersByChild.set(target, parents);
      }
    }
  }
  const queue = [...required];
  for (let index = 0; index < queue.length; index++) for (const owner of ownersByChild.get(queue[index]!) ?? [])
    if (!required.has(owner)) { required.add(owner); queue.push(owner); }
  return { ...facts, ...(aliasedCells.size ? { aliasedCells } : {}), functions: new Map(functions.map(fn => {
    const plan = facts.functions.get(fn.functionId)!;
    const initializedGuards = new Set(extraInitializedGuardsByFn.get(fn.functionId) ?? plan.initializedGuards);
    const elidedChecks = new Map(plan.elidedChecks);
    if (nativeModuleSlots.size) for (const op of fn.operations) {
      if (op.kind !== 'Guard.DefinedLexical' || initializedGuards.has(op.operationId)) continue;
      const read = originFor(fn)(roleValue(op, 'value'));
      if (read?.kind !== 'Binding.LocalModuleLoad' || !nativeModuleSlots.has(Number(read.immediates[0]?.value))) continue;
      initializedGuards.add(op.operationId);
      elidedChecks.set(read.operationId, [...elidedChecks.get(read.operationId) ?? [], op.operationId]);
    }
    const needed = required.has(fn.functionId);
    const filteredDeclarations = aliasedCells.size ?
      new Map([...plan.declarations].flatMap(([id, cells]) => {
        const kept = cells.filter(c => !aliasedCells.has(c.cellId));
        return kept.length ? [[id, kept] as const] : [];
      })) : plan.declarations;
    const filteredBridges = needed ? (aliasedCells.size ?
      new Map([...plan.bridges].flatMap(([id, cells]) => {
        const kept = cells.filter(c => !aliasedCells.has(c.cellId));
        return kept.length ? [[id, kept] as const] : [];
      })) : plan.bridges) : new Map();
    const nextElidedStores = elidedStoresByFn.get(fn.functionId) ?? plan.elidedLexicalStores;
    return [fn.functionId, { ...plan, runtimeEnvironmentRequired: needed,
      declarations: filteredDeclarations,
      bridges: filteredBridges,
      ...(nextElidedStores ? { elidedLexicalStores: nextElidedStores } : {}),
      initializedGuards, elidedChecks,
      elidedEnvironmentOperationIds: new Set(needed ? [] : fn.operations.filter(op =>
        op.kind === 'Environment.Push' || op.kind === 'Environment.Pop').map(op => op.operationId)),
    }];
  })) };
}
