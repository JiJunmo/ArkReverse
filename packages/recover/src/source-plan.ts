import type { AstFunctionPlan, SirFunction, SirOperation } from "@arkreverse/sir";
import type { FunctionBindingFacts } from "./bindings.js";
import { analyzeAsyncProtocol, planFunctionControlFlow, type AsyncProtocolAnalysis } from "./control-flow-plan.js";
import { planFunctionExpressions } from "./expression-plan.js";
import { resultDefinitions, roleValue } from "./operation-utils.js";

export type OperationEmissionDecision =
  | { readonly mode: "emit" }
  | {
      readonly mode: "absorbed";
      readonly ownerOperationId: string;
      readonly reason:
        | "direct-method-call"
        | "direct-function-call"
        | "numeric-conversion"
        | "same-block-move"
        | "branch-condition"
        | "condition-sentinel"
        | "async-reject-return"
        | "generator-suspend";
      readonly sourceOperationIds: readonly string[];
    }
  | {
      readonly mode: "value-substituted";
      readonly substituteValueId: string | null;
      readonly reason:
        | "structured-member-receiver"
        | "structured-member-undefined"
        | "initialized-lexical-guard";
      readonly sourceOperationIds: readonly string[];
    }
  | {
      readonly mode: "declaration-only";
      readonly declarations: readonly { readonly cellId: string; readonly name: string }[];
      readonly reason: "elided-environment-with-declarations";
      readonly sourceOperationIds: readonly string[];
    }
  | {
      readonly mode: "omitted";
      readonly reason:
        | "structured-member"
        | "elided-module-init"
        | "reduced-flow-protocol"
        | "dead-dataflow"
        | "environment-pop"
        | "elided-lexical-store"
        | "elided-environment"
        | "async-protocol"
        | "control-terminator"
        | "generator-suspend";
      readonly sourceOperationIds: readonly string[];
    };

export interface OperationExpressionSubstitution {
  readonly kind: "receiver" | "value" | "undefined";
  readonly targetValueId: string | null;
  readonly reason:
    | "structured-member-receiver"
    | "structured-member-undefined"
    | "initialized-lexical-guard";
}

export interface OperationEmissionPlan {
  readonly functionId: string;
  readonly graphRevision: number;
  readonly decisions: ReadonlyMap<string, OperationEmissionDecision>;
  readonly expressionSubstitutions: ReadonlyMap<string, OperationExpressionSubstitution>;
  readonly suppressedValueIds: ReadonlySet<string>;
  readonly locallyDeclaredValueIds: ReadonlySet<string>;
  readonly forwardedMoveOperationIds: ReadonlySet<string>;
  readonly rejectedReturnIdsByRejectOperationId: ReadonlyMap<string, readonly string[]>;
  readonly suppressDispatchDeclarationOperationIds: ReadonlySet<string>;
}

const STRUCTURED_MEMBER_RECEIVER_KINDS = new Set([
  "Dyn.DefineGetterSetterByValue",
  "Dyn.Stownbyname",
  "Dyn.DefinePropertyByName",
]);

function isStructuredMemberOmissibleKind(kind: string): boolean {
  return kind === "Definition.Method" || kind === "Dyn.Ldobjbyname" || kind.startsWith("Dyn.Call");
}

function isStructuredMemberLivenessSkippedKind(kind: string): boolean {
  return isStructuredMemberOmissibleKind(kind) || STRUCTURED_MEMBER_RECEIVER_KINDS.has(kind);
}

/** One revision-bound decision transaction. Printers consume it without selecting a second strategy. */
export function planFunctionEmission(
  fn: SirFunction,
  ast: AstFunctionPlan,
  options: Parameters<typeof planFunctionExpressions>[2] & {
    readonly asyncProtocol?: AsyncProtocolAnalysis;
    readonly regionRecovery?: boolean;
    readonly bindings?: FunctionBindingFacts;
    readonly structuredMembers?: ReadonlySet<string>;
    readonly elidedModuleInitOperationIds?: ReadonlySet<string>;
  },
) {
  if (fn.functionId !== ast.functionId || fn.graphRevision !== ast.graphRevision)
    throw new Error("Emission input belongs to another function revision");
  if (options.bindings && (options.bindings.functionId !== fn.functionId || options.bindings.graphRevision !== fn.graphRevision))
    throw new Error("Binding facts belong to another function revision");

  const asyncProtocol = options.asyncProtocol ?? analyzeAsyncProtocol(fn);
  const flow = planFunctionControlFlow(fn, ast, asyncProtocol, undefined, !!options.regionRecovery);
  const expressions = planFunctionExpressions(fn, ast, options);
  const emissionPlan = buildOperationEmissionPlan(fn, ast, asyncProtocol, flow, expressions, options.bindings, options.structuredMembers, options.elidedModuleInitOperationIds);
  return { functionId: fn.functionId, graphRevision: fn.graphRevision, flow, expressions, emissionPlan };
}

function buildOperationEmissionPlan(
  fn: SirFunction,
  ast: AstFunctionPlan,
  asyncProtocol: AsyncProtocolAnalysis,
  flow: ReturnType<typeof planFunctionControlFlow>,
  expressions: ReturnType<typeof planFunctionExpressions>,
  bindings: FunctionBindingFacts | undefined,
  structuredMembers: ReadonlySet<string> | undefined,
  elidedModuleInitOperationIds: ReadonlySet<string> | undefined,
): OperationEmissionPlan {
  const definitions = resultDefinitions(fn);
  const operationById = new Map(fn.operations.map(op => [op.operationId, op]));
  const sirValueById = new Map(fn.values.map(v => [v.valueId, v]));
  const reducedFlow = flow.controlFlow.strategy === "region-reduction" ? flow.protectedFlow : null;

  const expressionSubstitutions = new Map<string, OperationExpressionSubstitution>();
  for (const op of fn.operations) {
    if (structuredMembers?.has(op.operationId)) {
      if (STRUCTURED_MEMBER_RECEIVER_KINDS.has(op.kind)) {
        expressionSubstitutions.set(op.operationId, {
          kind: "receiver",
          targetValueId: roleValue(op, "receiver"),
          reason: "structured-member-receiver",
        });
        continue;
      }
      if (op.kind === "Definition.Method" || op.kind.startsWith("Dyn.Call")) {
        expressionSubstitutions.set(op.operationId, {
          kind: "undefined",
          targetValueId: null,
          reason: "structured-member-undefined",
        });
        continue;
      }
    }
    if (bindings?.initializedGuards.has(op.operationId)) {
      expressionSubstitutions.set(op.operationId, {
        kind: "value",
        targetValueId: roleValue(op, "value"),
        reason: "initialized-lexical-guard",
      });
    }
  }

  const iterationValues = new Set([...(reducedFlow?.iterators?.values() ?? [])].map(i => i.candidate.iterationValueId));
  const materializedValueIds = new Set([
    ...ast.bindings.flatMap(b => (b.valueId === null ? [] : [b.valueId])),
    ...iterationValues,
  ]);

  const suppressedValueIds = new Set([
    ...(reducedFlow?.suppressedValueIds ?? []),
    ...expressions.immutableValueRoots.keys(),
  ]);

  if (reducedFlow) {
    const liveOps = new Set<string>();
    for (const op of fn.operations) {
      if (["Core.Move", "Core.Phi", "Core.CatchPhi"].includes(op.kind)) continue;
      if (
        reducedFlow.elidedOperationIds?.has(op.operationId) ||
        asyncProtocol.elidedOperationIds.has(op.operationId) ||
        bindings?.removedPops.has(op.operationId) ||
        bindings?.elidedLexicalStores?.has(op.operationId) ||
        bindings?.elidedEnvironmentOperationIds?.has(op.operationId) ||
        elidedModuleInitOperationIds?.has(op.operationId)
      ) continue;
      if (
        op.kind === "Guard.DefinedLexical" &&
        bindings?.initializedGuards.has(op.operationId) &&
        !op.resultValueIds.some(id => materializedValueIds.has(id))
      ) continue;
      if (structuredMembers?.has(op.operationId) && isStructuredMemberLivenessSkippedKind(op.kind)) continue;
      op.operandValueIds.forEach(id => liveOps.add(id));
    }
    for (const iterator of reducedFlow.iterators?.values() ?? []) {
      liveOps.add(iterator.candidate.iterableValueId);
      liveOps.add(iterator.candidate.iterationValueId);
    }
    let propagated = true;
    while (propagated) {
      propagated = false;
      for (const id of [...liveOps]) {
        const def = definitions.get(id);
        if (def && ["Core.Move", "Core.Phi", "Core.CatchPhi"].includes(def.kind)) {
          for (const inp of def.operandValueIds) {
            if (!liveOps.has(inp)) {
              liveOps.add(inp);
              propagated = true;
            }
          }
        }
      }
    }
    for (const op of fn.operations) {
      if (!["Core.Move", "Core.Phi", "Core.CatchPhi"].includes(op.kind)) continue;
      for (const id of op.resultValueIds) {
        if (!liveOps.has(id)) suppressedValueIds.add(id);
      }
    }
  }

  const locallyDeclaredValueIds = new Set<string>();
  const { normalControlFlow, protectedFlow, acyclicControlFlow, naturalLoopControlFlow, dispatch } = flow;
  if (dispatch && (normalControlFlow !== null || protectedFlow !== null || acyclicControlFlow !== null || naturalLoopControlFlow !== null)) {
    const exceptionSourceBlocks = new Set(fn.edges.filter(edge => edge.kind === "exception").map(edge => edge.fromBlockId));
    const edgeReferencedBindingIds = new Set<string>();
    const edgeReferencedValueIds = new Set(expressions.edgeReferencedValueIds);
    for (const copy of ast.edgeCopies) {
      for (const move of copy.sequentialMoves) {
        edgeReferencedBindingIds.add(move.targetBindingId);
        if (move.source.kind === "binding") edgeReferencedBindingIds.add(move.source.id);
        else edgeReferencedValueIds.add(move.source.id);
      }
    }
    for (const binding of ast.bindings) {
      if (
        binding.kind !== "temporary" ||
        binding.valueId === null ||
        edgeReferencedBindingIds.has(binding.bindingId) ||
        edgeReferencedValueIds.has(binding.valueId)
      ) continue;
      const valueInfo = sirValueById.get(binding.valueId);
      const definition = definitions.get(binding.valueId);
      if (
        valueInfo === undefined ||
        definition === undefined ||
        exceptionSourceBlocks.has(definition.blockId) ||
        asyncProtocol.elidedOperationIds.has(definition.operationId) ||
        expressions.fusedCallElidedOperationIds.has(definition.operationId) ||
        expressions.conditionProducers.has(definition.operationId) ||
        expressions.conditionSentinels.has(definition.operationId)
      ) continue;
      const usersStayInBlock = valueInfo.userOperationIds.every(
        operationId => operationById.get(operationId)?.blockId === definition.blockId,
      );
      if (usersStayInBlock) locallyDeclaredValueIds.add(binding.valueId);
    }
  }

  const rejectedReturnIdsByRejectOperationId = new Map<string, string[]>();
  const rejectOwnerByReturnId = new Map<string, string>();
  for (const op of fn.operations) {
    if (op.kind !== "Control.Return") continue;
    const producer = definitions.get(roleValue(op, "value"));
    if (producer?.kind !== "Async.Reject") continue;
    const current = rejectedReturnIdsByRejectOperationId.get(producer.operationId) ?? [];
    current.push(op.operationId);
    rejectedReturnIdsByRejectOperationId.set(producer.operationId, current);
    rejectOwnerByReturnId.set(op.operationId, producer.operationId);
  }

  const callOwnerByElidedId = new Map<string, { ownerId: string; reason: "direct-method-call" | "direct-function-call" }>();
  for (const [callId, plan] of expressions.directMethodCalls) {
    for (const elidedId of plan.elidedOperationIds) {
      callOwnerByElidedId.set(elidedId, { ownerId: callId, reason: "direct-method-call" });
    }
  }
  for (const [callId, plan] of expressions.directFunctionCalls) {
    for (const elidedId of plan.elidedOperationIds) {
      callOwnerByElidedId.set(elidedId, { ownerId: callId, reason: "direct-function-call" });
    }
  }
  const numericOwnerByConversionId = new Map<string, string>();
  for (const [consumerId, convOp] of expressions.fusedNumericConversions) {
    numericOwnerByConversionId.set(convOp.operationId, consumerId);
  }
  const moveOwnerById = new Map<string, string>();
  for (const [consumerId, moveIds] of expressions.elidedMoveIdsByConsumerOperationId) {
    for (const moveId of moveIds) moveOwnerById.set(moveId, consumerId);
  }
  const conditionOwnerById = new Map<string, string>();
  for (const op of fn.operations) {
    if (op.kind !== "Control.If") continue;
    const prod = op.operandValueIds[0] ? definitions.get(op.operandValueIds[0]) : undefined;
    if (prod && expressions.conditionProducers.has(prod.operationId)) {
      conditionOwnerById.set(prod.operationId, op.operationId);
    }
    const sent = op.operandValueIds[1] ? definitions.get(op.operandValueIds[1]) : undefined;
    if (sent && expressions.conditionSentinels.has(sent.operationId)) {
      conditionOwnerById.set(sent.operationId, op.operationId);
    }
  }
  const resumeOwnerBySuspendId = new Map<string, string>();
  for (const [resumeId, suspendId] of asyncProtocol.suspendOperationIdByResumeOperationId) {
    resumeOwnerBySuspendId.set(suspendId, resumeId);
  }

  const findMaterializedGuardSnapshot = (operation: SirOperation): string | null => {
    let input = roleValue(operation, "value");
    const seen = new Set<string>();
    while (!seen.has(input)) {
      seen.add(input);
      if (materializedValueIds.has(input)) return input;
      const op = definitions.get(input);
      if (op?.kind !== "Core.Move") break;
      input = op.operandValueIds[0]!;
    }
    return null;
  };

  const decisions = new Map<string, OperationEmissionDecision>();
  const forwardedMoveOperationIds = new Set<string>();
  const suppressDispatchDeclarationOperationIds = new Set<string>([
    ...asyncProtocol.elidedOperationIds,
    ...expressions.elidedNumericConversions,
    ...expressions.fusedCallElidedOperationIds,
  ]);

  for (const op of fn.operations) {
    if (
      op.kind === "Core.Move" &&
      (expressions.elidedMoveOperationIds.has(op.operationId) || reducedFlow?.elidedOperationIds?.has(op.operationId))
    ) {
      forwardedMoveOperationIds.add(op.operationId);
    }

    if (elidedModuleInitOperationIds?.has(op.operationId)) {
      decisions.set(op.operationId, {
        mode: "omitted",
        reason: "elided-module-init",
        sourceOperationIds: [op.operationId],
      });
      continue;
    }

    if (
      structuredMembers?.has(op.operationId) &&
      isStructuredMemberOmissibleKind(op.kind) &&
      op.resultValueIds.every(
        id =>
          suppressedValueIds.has(id) ||
          !sirValueById.get(id)?.userOperationIds.some(userId => !structuredMembers.has(userId)),
      )
    ) {
      decisions.set(op.operationId, {
        mode: "omitted",
        reason: "structured-member",
        sourceOperationIds: [op.operationId],
      });
      continue;
    }

    if (reducedFlow?.elidedOperationIds?.has(op.operationId)) {
      decisions.set(op.operationId, {
        mode: "omitted",
        reason: "reduced-flow-protocol",
        sourceOperationIds: [op.operationId],
      });
      continue;
    }

    if (
      ["Core.Move", "Core.Phi", "Core.CatchPhi"].includes(op.kind) &&
      op.resultValueIds.every(id => suppressedValueIds.has(id))
    ) {
      decisions.set(op.operationId, {
        mode: "omitted",
        reason: "dead-dataflow",
        sourceOperationIds: [op.operationId],
      });
      continue;
    }

    if (bindings?.removedPops.has(op.operationId)) {
      decisions.set(op.operationId, {
        mode: "omitted",
        reason: "environment-pop",
        sourceOperationIds: [op.operationId],
      });
      continue;
    }

    if (bindings?.elidedLexicalStores?.has(op.operationId)) {
      decisions.set(op.operationId, {
        mode: "omitted",
        reason: "elided-lexical-store",
        sourceOperationIds: [op.operationId],
      });
      continue;
    }

    if (bindings?.elidedEnvironmentOperationIds?.has(op.operationId)) {
      const declarations = bindings.declarations.get(op.operationId);
      if (declarations?.length) {
        decisions.set(op.operationId, {
          mode: "declaration-only",
          declarations,
          reason: "elided-environment-with-declarations",
          sourceOperationIds: [op.operationId],
        });
      } else {
        decisions.set(op.operationId, {
          mode: "omitted",
          reason: "elided-environment",
          sourceOperationIds: [op.operationId],
        });
      }
      continue;
    }

    if (asyncProtocol.elidedOperationIds.has(op.operationId)) {
      decisions.set(op.operationId, {
        mode: "omitted",
        reason: "async-protocol",
        sourceOperationIds: [op.operationId],
      });
      continue;
    }

    if (expressions.fusedCallElidedOperationIds.has(op.operationId)) {
      const owner = callOwnerByElidedId.get(op.operationId);
      decisions.set(op.operationId, {
        mode: "absorbed",
        ownerOperationId: owner?.ownerId ?? op.operationId,
        reason: owner?.reason ?? "direct-method-call",
        sourceOperationIds: [op.operationId],
      });
      continue;
    }

    if (expressions.elidedMoveOperationIds.has(op.operationId)) {
      decisions.set(op.operationId, {
        mode: "absorbed",
        ownerOperationId: moveOwnerById.get(op.operationId) ?? op.operationId,
        reason: "same-block-move",
        sourceOperationIds: [op.operationId],
      });
      continue;
    }

    if (expressions.elidedNumericConversions.has(op.operationId)) {
      decisions.set(op.operationId, {
        mode: "absorbed",
        ownerOperationId: numericOwnerByConversionId.get(op.operationId) ?? op.operationId,
        reason: "numeric-conversion",
        sourceOperationIds: [op.operationId],
      });
      continue;
    }

    if (expressions.conditionProducers.has(op.operationId)) {
      decisions.set(op.operationId, {
        mode: "absorbed",
        ownerOperationId: conditionOwnerById.get(op.operationId) ?? op.operationId,
        reason: "branch-condition",
        sourceOperationIds: [op.operationId],
      });
      continue;
    }

    if (expressions.conditionSentinels.has(op.operationId)) {
      decisions.set(op.operationId, {
        mode: "absorbed",
        ownerOperationId: conditionOwnerById.get(op.operationId) ?? op.operationId,
        reason: "condition-sentinel",
        sourceOperationIds: [op.operationId],
      });
      continue;
    }

    if (["Core.Parameter", "Core.Phi", "Core.CatchPhi", "Control.If", "Control.Jump"].includes(op.kind)) {
      decisions.set(op.operationId, {
        mode: "omitted",
        reason: "control-terminator",
        sourceOperationIds: [op.operationId],
      });
      continue;
    }

    if (
      op.kind === "Guard.DefinedLexical" &&
      bindings?.initializedGuards.has(op.operationId) &&
      !op.resultValueIds.some(id => materializedValueIds.has(id))
    ) {
      const snapshotValueId = findMaterializedGuardSnapshot(op);
      if (snapshotValueId !== null) {
        decisions.set(op.operationId, {
          mode: "value-substituted",
          substituteValueId: snapshotValueId,
          reason: "initialized-lexical-guard",
          sourceOperationIds: [op.operationId],
        });
        continue;
      }
    }

    if (op.kind === "Control.Return" && rejectOwnerByReturnId.has(op.operationId)) {
      decisions.set(op.operationId, {
        mode: "absorbed",
        ownerOperationId: rejectOwnerByReturnId.get(op.operationId)!,
        reason: "async-reject-return",
        sourceOperationIds: [op.operationId],
      });
      continue;
    }

    if (op.kind === "Generator.Suspend") {
      const resumeOwner = resumeOwnerBySuspendId.get(op.operationId);
      if (resumeOwner !== undefined) {
        decisions.set(op.operationId, {
          mode: "absorbed",
          ownerOperationId: resumeOwner,
          reason: "generator-suspend",
          sourceOperationIds: [op.operationId],
        });
      } else {
        decisions.set(op.operationId, {
          mode: "omitted",
          reason: "generator-suspend",
          sourceOperationIds: [op.operationId],
        });
      }
      continue;
    }

    decisions.set(op.operationId, { mode: "emit" });
  }

  return {
    functionId: fn.functionId,
    graphRevision: fn.graphRevision,
    decisions,
    expressionSubstitutions,
    suppressedValueIds,
    locallyDeclaredValueIds,
    forwardedMoveOperationIds,
    rejectedReturnIdsByRejectOperationId,
    suppressDispatchDeclarationOperationIds,
  };
}
