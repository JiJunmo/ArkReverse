import type { SirProgramV1 } from '@arkreverse/sir';
import type { BindingFacts } from './bindings.js';
import type { RecoveryContextV1 } from './context.js';
import type { UnitCreationPlan } from './unit-creation-plan.js';
import { createCreationTargetResolver } from './operation-utils.js';

/** Plan runtime storage from its consumers, after placement decisions. A retained
 * creation may execute an original registered body, so it always keeps its
 * captured environment, even if another rendered body uses native bindings. */
export function planRuntimeEnvironments(programs: readonly SirProgramV1[], context: RecoveryContextV1,
  facts: BindingFacts, creations: UnitCreationPlan): BindingFacts {
  const functions = programs.flatMap(program => program.functions);
  const byKey = new Map(functions.flatMap(fn => fn.rawFunctionEntityKey ? [[fn.rawFunctionEntityKey, fn.functionId] as const] : []));
  const targetsFor = createCreationTargetResolver(context);
  const literals = new Map(context.literalArrays.map(buffer => [buffer.rawEntityKey, buffer]));
  const required = new Set<string>();
  const ownersByChild = new Map<string, Set<string>>();
  const retained = new Set(creations.events.filter(event => event.mode === 'retain').map(event => event.operationId));
  for (const fn of functions) {
    const plan = facts.functions.get(fn.functionId)!;
    const values = new Map(fn.values.map(value => [value.valueId, value]));
    for (const op of fn.operations) {
      const unresolvedLoad = op.kind === 'Binding.LexicalLoad' && !plan.reads.has(op.operationId);
      const unresolvedStore = op.kind === 'Binding.LexicalStore' && !plan.writes.has(op.operationId);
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
  return { ...facts, functions: new Map(functions.map(fn => {
    const plan = facts.functions.get(fn.functionId)!;
    const needed = required.has(fn.functionId);
    return [fn.functionId, { ...plan, runtimeEnvironmentRequired: needed,
      bridges: needed ? plan.bridges : new Map(),
      elidedEnvironmentOperationIds: new Set(needed ? [] : fn.operations.filter(op =>
        op.kind === 'Environment.Push' || op.kind === 'Environment.Pop').map(op => op.operationId)),
    }];
  })) };
}
