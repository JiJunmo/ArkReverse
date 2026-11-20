import type { AstFunctionPlan, SirFunction, SirOperation } from "@arkreverse/sir";
import type { RecoveredExpressionV1 } from "./model.js";
import { roleValue, callArgumentValueIds, payloadString, unsignedImmediate, observable, resultDefinitions,
  onlyControlAndDeadPhiUses } from "./operation-utils.js";

export interface InlineLiteralBuilderPlan {
  readonly rootOperation: SirOperation;
  readonly mutationOperations: readonly SirOperation[];
}
export interface StandaloneLiteralBuilderPlan {
  readonly rootOperation: SirOperation;
  readonly outputValueId: string;
  readonly ownerOperationId: string;
  readonly mutationOperations: readonly SirOperation[];
  readonly aliasOperationIds: readonly string[];
  readonly elidedOperationIds: readonly string[];
}
export interface InlineCallArgumentPlan {
  readonly operations: readonly SirOperation[];
  readonly literalBuildersByOperationId: ReadonlyMap<string, InlineLiteralBuilderPlan>;
  readonly definedLexicalGuardsByValueId: ReadonlyMap<string, SirOperation>;
}
export interface DirectMethodCallPlan {
  readonly receiverValueId: string | null;
  readonly receiverGlobalName: string | null;
  readonly receiverCallOperationId: string | null;
  readonly receiverAliasOperationIds: readonly string[];
  readonly propertyName: string;
  readonly elidedOperationIds: readonly string[];
  readonly inlineArgumentOperationIds: ReadonlySet<string>;
  readonly literalBuildersByOperationId: ReadonlyMap<string, InlineLiteralBuilderPlan>;
  readonly definedLexicalGuardsByValueId: ReadonlyMap<string, SirOperation>;
}

export const CALL_WITH_RECEIVER_KINDS = new Set(["Dyn.Callthis0", "Dyn.Callthis1", "Dyn.Callthis2", "Dyn.Callthis3",
  "Dyn.Callthisrange", "Dyn.Callthis0withname", "Dyn.Callthis1withname", "Dyn.Callthis2withname",
  "Dyn.Callthis3withname", "Dyn.Callthisrangewithname"]);
export const CALL_WITH_UNDEFINED_RECEIVER_KINDS = new Set(["Dyn.Callarg0", "Dyn.Callarg1", "Dyn.Callargs2",
  "Dyn.Callargs3", "Dyn.Callrange"]);
const GLOBAL_LOAD_KINDS = new Set(["Dyn.Tryldglobalbyname", "Dyn.Ldglobalvar", "Dyn.Ldglobalbyname"]);
const INLINE_CALL_ARGUMENT_KINDS = new Set([
  "Core.ConstantBits", "Core.Move", "Literal.Integer", "Literal.Float", "Literal.String", "Literal.Null",
  "Literal.Boolean", "Literal.Undefined", "Literal.NaN", "Literal.Infinity", "Definition.EmptyArray",
  "Definition.EmptyObject", "Definition.ArrayFromBuffer", "Definition.ObjectFromBuffer", "Dyn.Add",
  "Dyn.Subtract", "Dyn.Multiply", "Dyn.Divide", "Dyn.Remainder", "Dyn.Exponentiate", "Dyn.LessThan",
  "Dyn.LessThanOrEqual", "Dyn.GreaterThan", "Dyn.GreaterThanOrEqual", "Dyn.Equal", "Dyn.NotEqual",
  "Dyn.StrictEqual", "Dyn.StrictNotEqual", "Dyn.Negate", "Dyn.BitwiseNot", "Dyn.TypeOf", "Dyn.In",
  "Dyn.InstanceOf", "Dyn.Tryldglobalbyname", "Dyn.Ldglobalvar", "Dyn.Ldglobalbyname", "Dyn.Ldobjbyname",
  "Dyn.Ldobjbyvalue", "Binding.LexicalLoad", "Guard.DefinedLexical", "Definition.Function",
  "Binding.LocalModuleLoad", "Binding.ExternalModuleLoad", "Binding.LazyModuleLoad",
]);
const LITERAL_BUILDER_ROOT_KINDS = new Set(["Definition.EmptyArray", "Definition.EmptyObject",
  "Definition.ArrayFromBuffer", "Definition.ObjectFromBuffer"]);
const LITERAL_BUILDER_MUTATION_KINDS = new Set(["Dyn.DefinePropertyByName",
  "Dyn.Stownbyname", "Dyn.Stownbyindex"]);

const JS_RESERVED = new Set("await break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof let new null return static super switch this throw true try typeof var void while with yield".split(" "));

/** All fusion decisions use SSA identities and operation order, before syntax is constructed. */
export function planFunctionExpressions(fn: SirFunction, plan: AstFunctionPlan, options: {
  readonly applicationRuntime: boolean;
  readonly reservedNames: ReadonlySet<string>;
  readonly readableConstants?: boolean;
  readonly readableExpressions?: boolean;
  readonly recoverLiteral: (operation: SirOperation, value: (valueId: string) => RecoveredExpressionV1) => RecoveredExpressionV1;
}) {
  const operationById = new Map(fn.operations.map(op => [op.operationId, op]));
  const edgesById = new Map(fn.edges.map(edge => [edge.edgeId, edge]));
  const definitions = resultDefinitions(fn);
  const immutableValueRoots=new Map<string,string>(),constantRoots=new Map<string,string|null>();
  const primitiveKinds=new Set(['Literal.Integer','Literal.String','Literal.Boolean','Literal.Null','Literal.Undefined']);
  const immutableRoot=(id:string,active=new Set<string>()):string|null=>{
    if(active.has(id))return null;if(constantRoots.has(id))return constantRoots.get(id)!;
    const op=definitions.get(id);let root:string|null=null;
    if(op?.semanticStatus==='lowered'&&!op.effects.mayThrow&&!op.effects.mayInvokeUserCode&&!op.effects.maySuspend&&
      !op.effects.allocatesIdentity&&!op.effects.orderBarrier&&!op.effects.reads.length&&!op.effects.writes.length){
      if(primitiveKinds.has(op.kind))root=id;
      else if(op.kind==='Core.Move'&&op.operandValueIds.length===1||op.kind==='Core.Phi'&&op.operandValueIds.length>0&&
        op.phiOperands.length===op.operandValueIds.length&&op.phiOperands.every(operand=>operand.status==='bound')){
        const roots=op.operandValueIds.map(value=>immutableRoot(value,new Set(active).add(id)));
        if(roots[0]&&roots.every(value=>value===roots[0]))root=roots[0];
      }
    }
    constantRoots.set(id,root);return root;
  };
  if(options.readableConstants)for(const op of fn.operations)if(['Core.Move','Core.Phi'].includes(op.kind))
    for(const id of op.resultValueIds){const root=immutableRoot(id);if(root&&root!==id)immutableValueRoots.set(id,root);}
  const parameterValueIds = new Set(fn.parameterValueIds);
  const materializedValueIds = new Set(plan.bindings.flatMap(binding => binding.valueId === null ? [] : [binding.valueId]));
  const recoverExpression = options.recoverLiteral;
  const globalIdentifierNames = new Map<string, string>();
  for (const op of fn.operations) {
    if (!options.applicationRuntime || !GLOBAL_LOAD_KINDS.has(op.kind)) continue;
    const name = op.payload.values.find(value => value.kind === "string")?.displayText;
    if (name === undefined) continue; // A dead operation need not have printable payload evidence.
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) && !name.startsWith("__ark_") && !options.reservedNames.has(name) &&
      !JS_RESERVED.has(name)) globalIdentifierNames.set(op.operationId, name);
  }
  const directGlobalIdentifierName = (op: SirOperation) => globalIdentifierNames.get(op.operationId) ?? null;
  const valueInfoById = new Map(fn.values.map((item) => [item.valueId, item]));
  const sirBlockById = new Map(fn.blocks.map(block => [block.blockId, block]));
  const fusedNumericConversions = new Map<string, SirOperation>();
  const elidedNumericConversions = new Set<string>();
  for (const conversion of fn.operations.filter(operation => operation.kind === "Dyn.ToNumeric")) {
    const result = fn.values.find(value => value.valueId === conversion.resultValueIds[0]);
    const update = result?.userOperationIds.length === 1 ? operationById.get(result.userOperationIds[0]!) : undefined;
    const block = sirBlockById.get(conversion.blockId);
    // The update performs the same conversion. Fuse only a single direct use with
    // no intervening operation and no separate observable exception transfer.
    if (!update || !["Dyn.Increment", "Dyn.Decrement"].includes(update.kind) || !block ||
        block.operationIds[block.operationIds.indexOf(conversion.operationId) + 1] !== update.operationId ||
        block.successorEdgeIds.some(id => edgesById.get(id)?.kind === "exception")) continue;
    fusedNumericConversions.set(update.operationId, conversion);
    elidedNumericConversions.add(conversion.operationId);
  }
  const directMethodCalls = new Map<string, DirectMethodCallPlan>();
  const directFunctionCalls = new Map<string, { readonly calleeGlobalName: string;
    readonly elidedOperationIds: readonly string[] }>();
  const fusedCallElidedOperationIds = new Set<string>();
  const transparentSource = (operation: SirOperation): string | null => {
    if (operation.kind === "Core.Move") return roleValue(operation, "source");
    if (operation.kind === "Core.Phi" && operation.operandValueIds.length > 0 &&
        operation.operandValueIds.every((item) => item === operation.operandValueIds[0]))
      return operation.operandValueIds[0]!;
    return null;
  };
  const moveRoot = (valueId: string): string => {
    const seen = new Set<string>(); let current = valueId;
    while (!seen.has(current)) {
      seen.add(current); const definition = definitions.get(current);
      if (definition === undefined) break;
      const source = transparentSource(definition); if (source === null) break;
      current = source;
    }
    return current;
  };
  const planInlineCallArguments = (call: SirOperation, interval: readonly SirOperation[],
                                   fixedOperationIds: ReadonlySet<string>): InlineCallArgumentPlan | null => {
    const intervalIds = new Set(interval.map((item) => item.operationId));
    const definedLexicalGuardsByValueId = new Map<string, SirOperation>();
    for (const guard of interval.filter((item) => item.kind === "Guard.DefinedLexical")) {
      const guardedValueId = roleValue(guard, "value");
      if ((valueInfoById.get(guard.resultValueIds[0]!)?.userOperationIds.length ?? 0) !== 0 ||
          definedLexicalGuardsByValueId.has(guardedValueId)) return null;
      definedLexicalGuardsByValueId.set(guardedValueId, guard);
    }
    const literalRoots = new Map(interval.filter((item) => LITERAL_BUILDER_ROOT_KINDS.has(item.kind))
      .map((item) => [item.operationId, item]));
    const literalRootForValue = (valueId: string): SirOperation | null => {
      const seen = new Set<string>(); let current = valueId;
      while (!seen.has(current)) {
        seen.add(current); const definition = definitions.get(current);
        if (definition === undefined || !intervalIds.has(definition.operationId)) return null;
        if (LITERAL_BUILDER_ROOT_KINDS.has(definition.kind)) return definition;
        if (definition.kind !== "Core.Move") return null;
        current = roleValue(definition, "source");
      }
      return null;
    };
    const mutationsByRootId = new Map<string, SirOperation[]>();
    for (const mutation of interval.filter((item) => LITERAL_BUILDER_MUTATION_KINDS.has(item.kind))) {
      const root = literalRootForValue(roleValue(mutation, "receiver"));
      if (root === null) return null;
      const mutations = mutationsByRootId.get(root.operationId) ?? []; mutations.push(mutation);
      mutationsByRootId.set(root.operationId, mutations);
    }
    const literalBuildersByOperationId = new Map<string, InlineLiteralBuilderPlan>();
    for (const root of literalRoots.values()) {
      const mutations = mutationsByRootId.get(root.operationId) ?? [];
      const base = recoverExpression(root, () => {
        throw new Error(`Literal builder ${root.operationId} unexpectedly depends on an input value.`);
      });
      if (base.kind === "object-literal") {
        if (mutations.some((item) => item.kind === "Dyn.Stownbyindex")) return null;
        const baseKeys: string[] = [];
        for (const property of base.properties) {
          if (property.key.kind !== "string-literal" || baseKeys.includes(property.key.value)) return null;
          baseKeys.push(property.key.value);
        }
        const mutationKeys = mutations.map(payloadString);
        if (new Set(mutationKeys).size !== mutationKeys.length) return null;
        const finalKeys = [...baseKeys];
        for (const key of mutationKeys) if (!finalKeys.includes(key)) finalKeys.push(key);
        if (finalKeys.filter((key) => mutationKeys.includes(key)).some((key, index) => key !== mutationKeys[index]))
          return null;
      } else if (base.kind === "array-literal") {
        if (mutations.some((item) => item.kind !== "Dyn.Stownbyindex")) return null;
        const indexes = mutations.map((item) => unsignedImmediate(item, item.immediates.length - 1,
          "own-property index"));
        if (new Set(indexes).size !== indexes.length || indexes.some((item, index) => index > 0 &&
            item <= indexes[index - 1]!)) return null;
        const appended = indexes.filter((item) => item >= base.elements.length);
        if (appended.some((item, index) => item !== base.elements.length + index)) return null;
      } else return null;
      literalBuildersByOperationId.set(root.operationId, { rootOperation: root, mutationOperations: mutations });
    }
    const selected: SirOperation[] = []; const selectedIds = new Set<string>(); const visiting = new Set<string>();
    const nestedCallOwnedOperationIds = new Set<string>();
    const emittedObservable: SirOperation[] = [];
    const select = (operation: SirOperation, emitted = true): void => {
      if (selectedIds.has(operation.operationId)) return;
      selectedIds.add(operation.operationId); selected.push(operation);
      if (emitted && observable(operation)) emittedObservable.push(operation);
      for (const valueId of operation.resultValueIds) {
        const guard = definedLexicalGuardsByValueId.get(valueId);
        if (guard !== undefined) select(guard);
      }
    };
    const markBuilderReference = (valueId: string, root: SirOperation): boolean => {
      const seen = new Set<string>(); let current = valueId;
      while (!seen.has(current)) {
        seen.add(current); const definition = definitions.get(current);
        if (definition === undefined || !intervalIds.has(definition.operationId)) return false;
        if (definition.operationId === root.operationId) return true;
        if (definition.kind !== "Core.Move") return false;
        select(definition, false); current = roleValue(definition, "source");
      }
      return false;
    };
    const collectedBuilders = new Set<string>();
    const collectBuilder = (root: SirOperation): boolean => {
      if (collectedBuilders.has(root.operationId)) return true;
      if (visiting.has(root.operationId)) return false;
      visiting.add(root.operationId); collectedBuilders.add(root.operationId); select(root);
      const plan = literalBuildersByOperationId.get(root.operationId)!;
      for (const mutation of plan.mutationOperations) {
        if (!markBuilderReference(roleValue(mutation, "receiver"), root) ||
            !collect(roleValue(mutation, "value"))) {
          visiting.delete(root.operationId); return false;
        }
        select(mutation);
      }
      visiting.delete(root.operationId); return true;
    };
    const collect = (valueId: string): boolean => {
      const definition = definitions.get(valueId);
      if (definition === undefined || !intervalIds.has(definition.operationId)) return true;
      const nestedCall = directMethodCalls.get(definition.operationId);
      if (nestedCall !== undefined) {
        if (visiting.has(definition.operationId) || nestedCall.elidedOperationIds.some((operationId) =>
          !intervalIds.has(operationId) || fixedOperationIds.has(operationId))) return false;
        visiting.add(definition.operationId);
        if (nestedCall.receiverValueId !== null) {
          const receiverDefinition = definitions.get(nestedCall.receiverValueId);
          if (receiverDefinition !== undefined && intervalIds.has(receiverDefinition.operationId) &&
              !selectedIds.has(receiverDefinition.operationId) && !collect(nestedCall.receiverValueId)) {
            visiting.delete(definition.operationId); return false;
          }
          if (receiverDefinition !== undefined && intervalIds.has(receiverDefinition.operationId))
            nestedCallOwnedOperationIds.add(receiverDefinition.operationId);
        }
        for (const operationId of nestedCall.elidedOperationIds) {
          const nestedOperation = operationById.get(operationId); if (nestedOperation === undefined) return false;
          nestedCallOwnedOperationIds.add(operationId); select(nestedOperation);
        }
        for (const argumentValueId of callArgumentValueIds(definition)) {
          const argumentDefinition = definitions.get(argumentValueId);
          if (argumentDefinition !== undefined && intervalIds.has(argumentDefinition.operationId) &&
              !selectedIds.has(argumentDefinition.operationId) && !collect(argumentValueId)) {
            visiting.delete(definition.operationId); return false;
          }
        }
        select(definition); visiting.delete(definition.operationId); return true;
      }
      if (fixedOperationIds.has(definition.operationId) || !INLINE_CALL_ARGUMENT_KINDS.has(definition.kind)) return false;
      if (selectedIds.has(definition.operationId)) return true;
      if (visiting.has(definition.operationId)) return false;
      const literalRoot = literalRootForValue(valueId);
      if (literalRoot !== null) {
        if (!collectBuilder(literalRoot) || !markBuilderReference(valueId, literalRoot)) return false;
        return true;
      }
      visiting.add(definition.operationId);
      if (!definition.operandValueIds.every(collect)) { visiting.delete(definition.operationId); return false; }
      visiting.delete(definition.operationId); select(definition); return true;
    };
    if (!callArgumentValueIds(call).every(collect)) return null;
    const actual = interval.filter((item) => !fixedOperationIds.has(item.operationId));
    if (actual.length !== selected.length) return null;
    const actualObservable = actual.filter(observable);
    if (actualObservable.length !== emittedObservable.length ||
        actualObservable.some((item, index) => item.operationId !== emittedObservable[index]?.operationId)) return null;
    const consumers = new Map([...selected, call].map((item) => [item.operationId, item]));
    for (const item of selected) for (const valueId of item.resultValueIds) {
      const users = valueInfoById.get(valueId)?.userOperationIds ?? [];
      if (users.some((operationId) => !consumers.has(operationId))) return null;
      const useCount = [...consumers.values()].reduce((count, consumer) =>
        count + consumer.operandValueIds.filter((operandValueId) => operandValueId === valueId).length, 0);
      const builderReference = literalRootForValue(valueId) !== null;
      const guardsValue = item.resultValueIds.some((resultValueId) =>
        definedLexicalGuardsByValueId.has(resultValueId));
      if (item.kind === "Guard.DefinedLexical" ? useCount !== 0 :
          LITERAL_BUILDER_MUTATION_KINDS.has(item.kind) ? useCount !== 0 : guardsValue ? useCount !== 2 :
          builderReference || nestedCallOwnedOperationIds.has(item.operationId) || !observable(item)
            ? useCount < 1 : useCount !== 1) return null;
    }
    for (const [rootOperationId, builder] of literalBuildersByOperationId) {
      if (!selectedIds.has(rootOperationId)) continue;
      const rootValues = selected.flatMap((item) => item.resultValueIds.filter((valueId) =>
        literalRootForValue(valueId)?.operationId === rootOperationId));
      let escapes = 0;
      for (const builderValueId of rootValues) for (const consumer of consumers.values()) {
        consumer.operandValueIds.forEach((operandValueId, operandIndex) => {
          if (operandValueId !== builderValueId) return;
          const role = consumer.operandRoles[operandIndex];
          if (consumer.kind === "Core.Move" ||
              (builder.mutationOperations.includes(consumer) && role === "receiver")) return;
          const parentRoot = LITERAL_BUILDER_MUTATION_KINDS.has(consumer.kind) && role === "value"
            ? literalRootForValue(roleValue(consumer, "receiver")) : null;
          if ((consumer.operationId === call.operationId && role?.startsWith("argument")) ||
              (parentRoot !== null && parentRoot.operationId !== rootOperationId)) escapes++;
          else escapes = Number.POSITIVE_INFINITY;
        });
      }
      if (escapes !== 1) return null;
    }
    return { operations: actual, literalBuildersByOperationId: new Map(
      [...literalBuildersByOperationId].filter(([operationId]) => selectedIds.has(operationId))),
      definedLexicalGuardsByValueId: new Map([...definedLexicalGuardsByValueId].filter(([valueId]) =>
        selectedIds.has(definitions.get(valueId)?.operationId ?? ""))) };
  };
  const incomingNormal = new Map<string, SirFunction["edges"][number][]>();
  const outgoingNormal = new Map<string, SirFunction["edges"][number][]>();
  const exceptionHandlerTarget = new Map<string, string>();
  const catchEnteredBlocks = new Set<string>();
  for (const b of fn.blocks) {
    incomingNormal.set(b.blockId, []);
    outgoingNormal.set(b.blockId, []);
    exceptionHandlerTarget.set(b.blockId, fn.edges.filter(e => e.fromBlockId === b.blockId && e.kind === "exception").map(e => e.toBlockId).sort().join("\0"));
  }
  for (const e of fn.edges) {
    if (e.kind === "exception") { catchEnteredBlocks.add(e.toBlockId); continue; }
    if (e.kind === "resume") continue;
    outgoingNormal.get(e.fromBlockId)?.push(e);
    incomingNormal.get(e.toBlockId)?.push(e);
  }
  const blockCanThrow = (blockId: string): boolean => {
    const b = sirBlockById.get(blockId);
    if (!b) return true;
    return b.operationIds.some(id => {
      const op = operationById.get(id);
      return !op || op.effects.mayThrow || op.semanticStatus !== "lowered";
    });
  };
  const linearBlockChain = (startBlockId: string, endBlockId: string): SirFunction["blocks"][number][] | null => {
    if (startBlockId === endBlockId) {
      const b = sirBlockById.get(startBlockId);
      return b ? [b] : null;
    }
    const targetProt = exceptionHandlerTarget.get(endBlockId);
    const chainBlocks: SirFunction["blocks"][number][] = [];
    let cur = endBlockId;
    const seen = new Set<string>();
    for (let steps = 0; steps < 32; steps++) {
      const b = sirBlockById.get(cur);
      if (!b || seen.has(cur)) return null;
      seen.add(cur);
      chainBlocks.unshift(b);
      if (cur === startBlockId) return chainBlocks;
      if (catchEnteredBlocks.has(cur)) return null;
      const preds = incomingNormal.get(cur) ?? [];
      if (preds.length !== 1) return null;
      const predId = preds[0]!.fromBlockId;
      if ((outgoingNormal.get(predId)?.length ?? 0) !== 1) return null;
      const predProt = exceptionHandlerTarget.get(predId);
      if (predProt !== targetProt && (!options.readableExpressions || predProt !== "" || blockCanThrow(predId))) return null;
      cur = predId;
    }
    return null;
  };
  for (const operation of fn.operations.filter((item) => CALL_WITH_RECEIVER_KINDS.has(item.kind))) {
    const calleeValueId = roleValue(operation, "callee"); const receiverValueId = roleValue(operation, "receiver");
    const receiverRoot = moveRoot(receiverValueId);
    const aliases: SirOperation[] = []; let currentValueId = calleeValueId; let consumerId = operation.operationId;
    let definition = definitions.get(currentValueId); let chainIsExclusive = true;
    while (definition?.kind === "Core.Move") {
      const users = valueInfoById.get(currentValueId)?.userOperationIds ?? [];
      if (users.length !== 1 || users[0] !== consumerId) { chainIsExclusive = false; break; }
      aliases.push(definition); consumerId = definition.operationId; currentValueId = roleValue(definition, "source");
      definition = definitions.get(currentValueId);
    }
    if (!chainIsExclusive || definition?.kind !== "Dyn.Ldobjbyname") continue;
    const propertyReceiverValueId = roleValue(definition, "receiver");
    if (moveRoot(propertyReceiverValueId) !== receiverRoot) continue;
    const producerUsers = valueInfoById.get(currentValueId)?.userOperationIds ?? [];
    if (producerUsers.length !== 1 || producerUsers[0] !== consumerId) continue;
    const chain = [definition, ...aliases];
    const pathBlocks = linearBlockChain(definition.blockId, operation.blockId);
    if (pathBlocks === null) continue;
    const pathBlockSet = new Set(pathBlocks.map(b => b.blockId));
    if (chain.some((item) => !pathBlockSet.has(item.blockId))) continue;
    const pathOperationIds = pathBlocks.length === 1
      ? pathBlocks[0]!.operationIds
      : pathBlocks.flatMap((b, idx) => idx < pathBlocks.length - 1
          ? b.operationIds.filter(id => operationById.get(id)?.kind !== "Control.Jump")
          : b.operationIds);
    const block = sirBlockById.get(operation.blockId);
    const producerIndex = pathOperationIds.indexOf(definition.operationId);
    const callIndex = pathOperationIds.indexOf(operation.operationId);
    if (block === undefined || producerIndex < 0 || callIndex <= producerIndex) continue;
    const receiverAliases = [...new Map([receiverValueId, propertyReceiverValueId].flatMap((valueId) => {
      const result: SirOperation[] = []; let current = valueId;
      while (current !== receiverRoot) {
        const move = definitions.get(current); if (move === undefined) return [];
        const source = transparentSource(move); if (source === null) return [];
        result.push(move); current = source;
      }
      return result;
    }).map((item) => [item.operationId, item])).values()];
    const between = pathOperationIds.slice(producerIndex + 1, callIndex)
      .map((operationId) => operationById.get(operationId))
      .filter((item): item is SirOperation => item !== undefined);
    const fixedOperationIds = new Set([...aliases, ...receiverAliases].map((item) => item.operationId));
    const hasObservableArgumentWork = between.some((item) =>
      !fixedOperationIds.has(item.operationId) && observable(item));
    const attemptedInlineArgumentPlan = planInlineCallArguments(operation, between, fixedOperationIds);
    const inlineArgumentPlan = attemptedInlineArgumentPlan ?? (!hasObservableArgumentWork
      ? { operations: [], literalBuildersByOperationId: new Map<string, InlineLiteralBuilderPlan>(),
          definedLexicalGuardsByValueId: new Map<string, SirOperation>() } : null);
    if (inlineArgumentPlan === null) continue;
    const inlineArgumentOperations = inlineArgumentPlan.operations;
    chain.push(...inlineArgumentOperations);
    let receiverGlobalName: string | null = null;
    let receiverCallOperationId: string | null = null;
    let stableReceiverValueId: string | null = parameterValueIds.has(receiverValueId) || materializedValueIds.has(receiverValueId)
      ? receiverValueId : parameterValueIds.has(receiverRoot) || materializedValueIds.has(receiverRoot) ? receiverRoot : null;
    const receiverRootDefinition = definitions.get(receiverRoot);
    const allowedReceiverConsumers = new Set([operation.operationId, definition.operationId,
      ...aliases.map((item) => item.operationId), ...receiverAliases.map((item) => item.operationId)]);
    const involvedReceiverValues = [receiverRoot, ...receiverAliases.flatMap((item) => item.resultValueIds)];
    const exclusiveReceiver = involvedReceiverValues.every((valueId) =>
      (valueInfoById.get(valueId)?.userOperationIds ?? []).every((operationId) =>
        allowedReceiverConsumers.has(operationId)));
    const exclusiveReceiverAliases = receiverAliases.flatMap((item) => item.resultValueIds).every((valueId) =>
      (valueInfoById.get(valueId)?.userOperationIds ?? []).every((operationId) =>
        allowedReceiverConsumers.has(operationId)));
    const receiverRootIsLocallyAvailable = parameterValueIds.has(receiverRoot) ||
      (materializedValueIds.has(receiverRoot) && receiverRootDefinition?.blockId === operation.blockId);
    if (stableReceiverValueId !== receiverRoot && receiverRootIsLocallyAvailable && exclusiveReceiverAliases &&
        receiverAliases.every((item) => pathBlockSet.has(item.blockId))) stableReceiverValueId = receiverRoot;
    const nestedReceiverCall = receiverRootDefinition === undefined ? undefined :
      directMethodCalls.get(receiverRootDefinition.operationId);
    if (nestedReceiverCall !== undefined && receiverRootDefinition !== undefined && exclusiveReceiver &&
        pathBlockSet.has(receiverRootDefinition.blockId) &&
        receiverAliases.every((item) => pathBlockSet.has(item.blockId))) {
      const receiverOperations = [...nestedReceiverCall.elidedOperationIds, receiverRootDefinition.operationId,
        ...receiverAliases.map((item) => item.operationId)];
      const receiverOperationSet = new Set(receiverOperations);
      const receiverIndexes = receiverOperations.map((operationId) => pathOperationIds.indexOf(operationId));
      const firstReceiverIndex = Math.min(...receiverIndexes);
      const receiverBetween = firstReceiverIndex < 0 ? [] : pathOperationIds.slice(firstReceiverIndex, producerIndex)
        .map((operationId) => operationById.get(operationId))
        .filter((item): item is SirOperation => item !== undefined);
      if (receiverIndexes.every((index) => index >= 0 && index < producerIndex) &&
          !receiverBetween.some((item) => !receiverOperationSet.has(item.operationId) && observable(item))) {
        receiverCallOperationId = receiverRootDefinition.operationId; stableReceiverValueId = null;
        chain.push(...receiverOperations.map((operationId) => operationById.get(operationId))
          .filter((item): item is SirOperation => item !== undefined));
      }
    }
    const globalName = receiverRootDefinition === undefined ? null : directGlobalIdentifierName(receiverRootDefinition);
    if (receiverCallOperationId === null && globalName !== null && receiverRootDefinition !== undefined &&
        pathBlockSet.has(receiverRootDefinition.blockId) &&
        receiverAliases.every((item) => pathBlockSet.has(item.blockId))) {
      const globalIndex = pathOperationIds.indexOf(receiverRootDefinition.operationId);
      const fusedOperations = new Set([definition.operationId, ...aliases.map((item) => item.operationId),
        ...receiverAliases.map((item) => item.operationId),
        ...inlineArgumentOperations.map((item) => item.operationId)]);
      const globalBetween = globalIndex < 0 ? [] : pathOperationIds.slice(globalIndex + 1, callIndex)
        .map((operationId) => operationById.get(operationId))
        .filter((item): item is SirOperation => item !== undefined);
      if (exclusiveReceiver && globalIndex >= 0 && globalIndex < producerIndex &&
          !globalBetween.some((item) => !fusedOperations.has(item.operationId) && observable(item))) {
        receiverGlobalName = globalName; stableReceiverValueId = null; chain.push(receiverRootDefinition, ...receiverAliases);
      }
    }
    if (receiverCallOperationId === null && receiverGlobalName === null &&
        stableReceiverValueId === receiverRoot && exclusiveReceiverAliases &&
        receiverAliases.every((item) => pathBlockSet.has(item.blockId))) chain.push(...receiverAliases);
    if (stableReceiverValueId === null && receiverGlobalName === null && receiverCallOperationId === null) continue;
    const elidedOperationIds = [...new Map(chain.map((item) => [item.operationId, item])).values()]
      .sort((left, right) => pathOperationIds.indexOf(left.operationId) - pathOperationIds.indexOf(right.operationId))
      .map((item) => item.operationId);
    directMethodCalls.set(operation.operationId,
      { receiverValueId: stableReceiverValueId, receiverGlobalName,
        receiverCallOperationId, receiverAliasOperationIds: receiverAliases.map(item => item.operationId),
        propertyName: payloadString(definition), elidedOperationIds,
        inlineArgumentOperationIds: new Set(inlineArgumentOperations.map((item) => item.operationId)),
        literalBuildersByOperationId: inlineArgumentPlan.literalBuildersByOperationId,
        definedLexicalGuardsByValueId: inlineArgumentPlan.definedLexicalGuardsByValueId });
    elidedOperationIds.forEach((operationId) => fusedCallElidedOperationIds.add(operationId));
  }
  for (const operation of fn.operations.filter((item) => CALL_WITH_UNDEFINED_RECEIVER_KINDS.has(item.kind))) {
    const aliases: SirOperation[] = []; let currentValueId = roleValue(operation, "callee");
    let consumerId = operation.operationId; let definition = definitions.get(currentValueId); let exclusive = true;
    while (definition?.kind === "Core.Move") {
      const users = valueInfoById.get(currentValueId)?.userOperationIds ?? [];
      if (users.length !== 1 || users[0] !== consumerId) { exclusive = false; break; }
      aliases.push(definition); consumerId = definition.operationId; currentValueId = roleValue(definition, "source");
      definition = definitions.get(currentValueId);
    }
    if (!exclusive || definition === undefined) continue;
    const globalName = directGlobalIdentifierName(definition); if (globalName === null || globalName === "eval") continue;
    const users = valueInfoById.get(currentValueId)?.userOperationIds ?? [];
    if (users.length !== 1 || users[0] !== consumerId) continue;
    const block = sirBlockById.get(operation.blockId);
    if (block === undefined || definition.blockId !== operation.blockId ||
        aliases.some((item) => item.blockId !== operation.blockId)) continue;
    const producerIndex = block.operationIds.indexOf(definition.operationId);
    const callIndex = block.operationIds.indexOf(operation.operationId);
    if (producerIndex < 0 || callIndex <= producerIndex) continue;
    const elided = new Set([definition.operationId, ...aliases.map((item) => item.operationId)]);
    const between = block.operationIds.slice(producerIndex + 1, callIndex)
      .map((operationId) => operationById.get(operationId))
      .filter((item): item is SirOperation => item !== undefined);
    if (between.some((item) => !elided.has(item.operationId) && observable(item))) continue;
    const elidedOperationIds = [...elided].sort((left, right) =>
      block.operationIds.indexOf(left) - block.operationIds.indexOf(right));
    directFunctionCalls.set(operation.operationId, { calleeGlobalName: globalName, elidedOperationIds });
    elidedOperationIds.forEach((operationId) => fusedCallElidedOperationIds.add(operationId));
  }
  const conditionProducers = new Set<string>(); const conditionSentinels = new Set<string>();
  for (const operation of fn.operations.filter((item) => item.kind === "Control.If")) {
    const producer = definitions.get(operation.operandValueIds[0]!)!;
    const block = fn.blocks.find(item => item.blockId === operation.blockId)!;
    if (onlyControlAndDeadPhiUses(fn, producer.resultValueIds[0]!, operation.operationId) &&
        block.operationIds[block.operationIds.indexOf(operation.operationId) - 1] === producer.operationId)
      conditionProducers.add(producer.operationId);
    const sentinel = operation.operandValueIds[1] === undefined ? undefined : definitions.get(operation.operandValueIds[1]);
    if (sentinel !== undefined) conditionSentinels.add(sentinel.operationId);
  }
  const edgeReferencedValueIds = new Set(plan.edgeCopies.flatMap((copy) => copy.sequentialMoves.flatMap((move) =>
    move.source.kind === "value" ? [move.source.id] : [])));
  // Stage 5.3: Assemble standalone object/array literal builders in SIR/Recover
  // (outside fused DirectMethodCallPlan arguments), preserving evaluation order,
  // exception partial-init visibility, key insertion order, and origin mapping.
  const standaloneLiteralBuildersByOwnerId = new Map<string, StandaloneLiteralBuilderPlan>();
  const standaloneLiteralElidedOperationIds = new Set<string>();
  const standaloneLiteralOwnerByElidedId = new Map<string, string>();
  for (const block of options.readableExpressions ? fn.blocks : []) {
    const hasExceptionEdge = block.successorEdgeIds.some((id) => edgesById.get(id)?.kind === "exception");
    for (let startIdx = 0; startIdx < block.operationIds.length; startIdx++) {
      const root = operationById.get(block.operationIds[startIdx]!);
      if (!root || !LITERAL_BUILDER_ROOT_KINDS.has(root.kind)) continue;
      if (fusedCallElidedOperationIds.has(root.operationId) || standaloneLiteralElidedOperationIds.has(root.operationId)) continue;
      if (root.resultValueIds.length !== 1) continue;
      const rootValueId = root.resultValueIds[0]!;
      if (conditionProducers.has(root.operationId) || conditionSentinels.has(root.operationId)) continue;
      const base = recoverExpression(root, () => {
        throw new Error(`Literal builder ${root.operationId} unexpectedly depends on an input value.`);
      });
      if (base.kind !== "object-literal" && base.kind !== "array-literal") continue;
      const aliasValues = new Set<string>([rootValueId]);
      const candidateAliases: SirOperation[] = [];
      const mutations: SirOperation[] = [];
      for (let idx = startIdx + 1; idx < block.operationIds.length; idx++) {
        const op = operationById.get(block.operationIds[idx]!);
        if (!op) break;
        if (fusedCallElidedOperationIds.has(op.operationId) || standaloneLiteralElidedOperationIds.has(op.operationId)) {
          if (op.operandValueIds.some((id) => aliasValues.has(id))) break;
          continue;
        }
        if (op.kind === "Core.Move" && op.operandValueIds.length === 1 && aliasValues.has(roleValue(op, "source")) &&
            op.resultValueIds.length === 1) {
          aliasValues.add(op.resultValueIds[0]!);
          candidateAliases.push(op);
          continue;
        }
        if ((LITERAL_BUILDER_MUTATION_KINDS.has(op.kind) || op.kind === "Dyn.DefineFieldByName") &&
            aliasValues.has(roleValue(op, "receiver"))) {
          const receiverIndex = op.operandRoles.indexOf("receiver");
          if (op.operandValueIds.some((id, i) => i !== receiverIndex && aliasValues.has(id))) break;
          if (op.resultValueIds.some((id) =>
            (valueInfoById.get(id)?.userOperationIds ?? []).length > 0 || edgeReferencedValueIds.has(id))) break;
          mutations.push(op);
          continue;
        }
        if (op.operandValueIds.some((id) => aliasValues.has(id))) break;
      }
      if (mutations.length === 0) continue;
      const lastMutation = mutations[mutations.length - 1]!;
      const lastIdx = block.operationIds.indexOf(lastMutation.operationId);
      if (lastIdx <= startIdx) continue;
      const activeAliases = candidateAliases.filter((alias) => block.operationIds.indexOf(alias.operationId) < lastIdx);
      const activeAliasValueIds = [rootValueId, ...activeAliases.map((alias) => alias.resultValueIds[0]!)];
      const builderOpSet = new Set<string>([
        root.operationId,
        ...activeAliases.map((alias) => alias.operationId),
        ...mutations.map((m) => m.operationId),
      ]);
      // At most one value among {root, activeAliases} may escape to external users or edge copies.
      const escapingValues = activeAliasValueIds.filter((valId) =>
        edgeReferencedValueIds.has(valId) ||
        (valueInfoById.get(valId)?.userOperationIds ?? []).some((userId) => !builderOpSet.has(userId)));
      if (escapingValues.length > 1) continue;
      const outputValueId = escapingValues.length === 1 ? escapingValues[0]! : rootValueId;
      const externalUsers = (valueInfoById.get(outputValueId)?.userOperationIds ?? []).filter((userId) => !builderOpSet.has(userId));
      if ((externalUsers.length > 0 || edgeReferencedValueIds.has(outputValueId)) && !materializedValueIds.has(outputValueId)) continue;
      const intervalMayThrow = block.operationIds.slice(startIdx + 1, lastIdx + 1).some((id) => {
        const op = operationById.get(id);
        return !op || op.effects.mayThrow || op.semanticStatus !== "lowered";
      });
      if (hasExceptionEdge && intervalMayThrow && edgeReferencedValueIds.has(outputValueId)) continue;
      let escapeSafe = true;
      for (const userId of externalUsers) {
        const userOp = operationById.get(userId);
        if (!userOp) { escapeSafe = false; break; }
        if (userOp.blockId === block.blockId) {
          if (block.operationIds.indexOf(userId) <= lastIdx) { escapeSafe = false; break; }
        } else if (hasExceptionEdge && intervalMayThrow) {
          escapeSafe = false; break;
        }
      }
      if (!escapeSafe) continue;
      // Validate literal keys/indexes strictly matching JS semantics.
      if (base.kind === "object-literal") {
        if (mutations.some((item) => item.kind === "Dyn.Stownbyindex")) continue;
        const baseKeys: string[] = [];
        let validBase = true;
        for (const property of base.properties) {
          if (property.key.kind !== "string-literal" || baseKeys.includes(property.key.value)) {
            validBase = false; break;
          }
          baseKeys.push(property.key.value);
        }
        if (!validBase) continue;
        const mutationKeys = mutations.map(payloadString);
        if (new Set(mutationKeys).size !== mutationKeys.length) continue;
        const finalKeys = [...baseKeys];
        for (const key of mutationKeys) if (!finalKeys.includes(key)) finalKeys.push(key);
        if (finalKeys.filter((key) => mutationKeys.includes(key)).some((key, index) => key !== mutationKeys[index])) {
          continue;
        }
      } else {
        if (mutations.some((item) => item.kind !== "Dyn.Stownbyindex")) continue;
        const indexes = mutations.map((item) => unsignedImmediate(item, item.immediates.length - 1, "own-property index"));
        if (new Set(indexes).size !== indexes.length || indexes.some((item, index) => index > 0 && item <= indexes[index - 1]!)) {
          continue;
        }
        const appended = indexes.filter((item) => item >= base.elements.length);
        if (appended.some((item, index) => item !== base.elements.length + index)) continue;
      }
      const aliasOperationIds = activeAliases.map((alias) => alias.operationId);
      const elidedOperationIds = [
        root.operationId,
        ...aliasOperationIds,
        ...mutations.slice(0, -1).map((m) => m.operationId),
      ];
      standaloneLiteralBuildersByOwnerId.set(lastMutation.operationId, {
        rootOperation: root,
        outputValueId,
        ownerOperationId: lastMutation.operationId,
        mutationOperations: mutations,
        aliasOperationIds,
        elidedOperationIds,
      });
      for (const elidedId of elidedOperationIds) {
        standaloneLiteralElidedOperationIds.add(elidedId);
        standaloneLiteralOwnerByElidedId.set(elidedId, lastMutation.operationId);
      }
    }
  }
  const elidedMoveOperationIds = new Set<string>();
  const moveConsumerByOperationId = new Map<string, string>();
  const stableMoveSource = (valueId: string): boolean => {
    if (parameterValueIds.has(valueId) || materializedValueIds.has(valueId)) return true;
    const definition = definitions.get(valueId);
    return definition?.kind === "Core.Move" && elidedMoveOperationIds.has(definition.operationId);
  };
  for (const move of fn.operations.filter((item) => item.kind === "Core.Move")) {
    if (fusedCallElidedOperationIds.has(move.operationId) || standaloneLiteralElidedOperationIds.has(move.operationId) ||
        edgeReferencedValueIds.has(move.resultValueIds[0]!)) continue;
    const resultValueId = move.resultValueIds[0]!; const users = valueInfoById.get(resultValueId)?.userOperationIds ?? [];
    if (users.length !== 1 || !stableMoveSource(roleValue(move, "source"))) continue;
    const user = operationById.get(users[0]!);
    if (user === undefined || user.blockId !== move.blockId || fusedCallElidedOperationIds.has(user.operationId) ||
        standaloneLiteralElidedOperationIds.has(user.operationId) || standaloneLiteralBuildersByOwnerId.has(user.operationId) ||
        conditionProducers.has(user.operationId) || conditionSentinels.has(user.operationId)) continue;
    const supportedConsumer = user.kind === "Core.Move" ||
      (!user.kind.startsWith("Core.") && !user.kind.startsWith("Control.") && !user.kind.startsWith("Async.") &&
       !user.kind.startsWith("Generator.") && !user.kind.startsWith("Environment."));
    if (!supportedConsumer) continue;
    elidedMoveOperationIds.add(move.operationId); moveConsumerByOperationId.set(move.operationId, user.operationId);
  }
  const elidedMoveIdsByConsumerOperationId = new Map<string, string[]>();
  for (const moveOperationId of elidedMoveOperationIds) {
    let consumerOperationId = moveConsumerByOperationId.get(moveOperationId)!; const seen = new Set<string>();
    while (elidedMoveOperationIds.has(consumerOperationId) && !seen.has(consumerOperationId)) {
      seen.add(consumerOperationId); consumerOperationId = moveConsumerByOperationId.get(consumerOperationId)!;
    }
    const ids = elidedMoveIdsByConsumerOperationId.get(consumerOperationId) ?? [];
    ids.push(moveOperationId); elidedMoveIdsByConsumerOperationId.set(consumerOperationId, ids);
  }
  return { functionId: fn.functionId, graphRevision: fn.graphRevision, globalIdentifierNames, immutableValueRoots,
    fusedNumericConversions, elidedNumericConversions, directMethodCalls, directFunctionCalls,
    fusedCallElidedOperationIds, standaloneLiteralBuildersByOwnerId, standaloneLiteralElidedOperationIds,
    standaloneLiteralOwnerByElidedId, conditionProducers, conditionSentinels, edgeReferencedValueIds,
    elidedMoveOperationIds, elidedMoveIdsByConsumerOperationId };
}
