import type { SirFunction, SirOperation } from "@arkreverse/sir";
import type { ClassBaseEvidenceV1, RecoveryModuleInputV1 } from "./context.js";

/** Intermediate evidence may retain a module-table slot until module bindings are available. */
export interface PendingClassBaseEvidenceV1 extends ClassBaseEvidenceV1 {
  readonly externalModuleSlot?: number;
  readonly externalMemberPath?: readonly string[];
}

/** Recover only compiler-evidenced class inheritance; this function never invents a symbol name. */
export function recoverClassBaseEvidenceV1(fn: Pick<SirFunction, "operations">,
                                           classOperation: SirOperation): PendingClassBaseEvidenceV1 {
  const operandIndex = classOperation.operandRoles.indexOf("baseClass");
  const valueId = operandIndex < 0 ? undefined : classOperation.operandValueIds[operandIndex];
  if (typeof valueId !== "string") return unknownBase(`${classOperation.operationId}:baseClass`, null);
  const definitions = new Map(fn.operations.flatMap((operation) =>
    operation.resultValueIds.map((resultValueId) => [resultValueId, operation] as const)));
  // A prior write in the same straight-line environment is bytecode evidence, not a guessed name.
  // Stop at environment changes and never infer a value across control-flow joins.
  for (let index = 0; index < fn.operations.length; index++) {
    const load = fn.operations[index]!;
    if (load.kind !== "Binding.LexicalLoad") continue;
    for (let prior = index - 1; prior >= 0; prior--) {
      const store = fn.operations[prior]!;
      if (store.blockId !== load.blockId || store.kind === "Environment.Push" || store.kind === "Environment.Pop") break;
      if (!["Core.Move", "Binding.LexicalLoad", "Binding.LexicalStore", "Guard.DefinedLexical",
        "Literal.Undefined", "Literal.Null", "Literal.Hole", "Literal.Boolean", "Literal.Integer",
        "Literal.Float", "Literal.Number", "Literal.String", "Literal.BigInt"].includes(store.kind)) break;
      if (store.kind !== "Binding.LexicalStore" || store.immediates[0]?.value !== load.immediates[0]?.value ||
          store.immediates[1]?.value !== load.immediates[1]?.value) continue;
      const stored = roleValue(store, "value");
      if (stored !== null) for (const result of load.resultValueIds) definitions.set(result,
        { ...load, kind: "Core.Move", operandRoles: ["source"], operandValueIds: [stored] });
      break;
    }
  }
  return describeBaseValue(valueId, definitions, new Set());
}

export function resolveClassBaseEvidenceV1(evidence: PendingClassBaseEvidenceV1,
                                           module: RecoveryModuleInputV1 | undefined): ClassBaseEvidenceV1 {
  const { externalModuleSlot, externalMemberPath, ...resolved } = evidence;
  if (externalModuleSlot === undefined) return resolved;
  const imported = module?.imports.find((item) => item.recordIndex === externalModuleSlot);
  const importedName = imported?.localName ?? imported?.importedName;
  const name = importedName === undefined ? undefined : [importedName, ...(externalMemberPath ?? [])].join(".");
  return typeof name === "string" && name.length > 0 ?
    { ...resolved, kind: "named", name, certainty: "candidate", ...(!externalMemberPath?.length ? { importSlot: externalModuleSlot } : {}) } : resolved;
}

function describeBaseValue(valueId: string, definitions: ReadonlyMap<string, SirOperation>,
                           visiting: ReadonlySet<string>): PendingClassBaseEvidenceV1 {
  if (visiting.has(valueId)) return unknownBase(valueId, null);
  const operation = definitions.get(valueId);
  if (operation === undefined) return unknownBase(valueId, null);
  const nextVisiting = new Set(visiting); nextVisiting.add(valueId);
  if (operation.kind === "Literal.Hole") return evidence("none", null, null, valueId, operation.operationId, "exact");
  if (operation.kind === "Literal.Null") return evidence("null", null, null, valueId, operation.operationId, "exact");
  if (operation.kind === "Core.Move") {
    const source = roleValue(operation, "source");
    return source === null ? unknownBase(valueId, operation.operationId) :
      rebase(describeBaseValue(source, definitions, nextVisiting), valueId, operation.operationId);
  }
  if (operation.kind === "Core.Phi" && operation.operandValueIds.length > 0 &&
      operation.operandValueIds.every((item) => item === operation.operandValueIds[0])) {
    return rebase(describeBaseValue(operation.operandValueIds[0]!, definitions, nextVisiting),
      valueId, operation.operationId);
  }
  if (operation.kind === "Definition.Class" || operation.kind === "Definition.Function") {
    const target = operation.payload.values.find((item) => item.kind === "function");
    if (typeof target?.rawEntityKey === "string") return evidence("class", target.backendRawName,
      target.rawEntityKey, valueId, operation.operationId, "exact");
  }
  if (operation.kind === "Guard.DefinedLexical") {
    const guarded = roleValue(operation, "value");
    const nested = guarded === null ? null : describeBaseValue(guarded, definitions, nextVisiting);
    const name = operation.payload.values.find((item) => item.kind === "string")?.displayText;
    if (nested?.externalModuleSlot !== undefined) return { ...nested, valueId, operationId: operation.operationId };
    if (nested?.rawFunctionEntityKey !== null && nested?.rawFunctionEntityKey !== undefined)
      return { ...nested, name: typeof name === "string" && name.length > 0 ? name : nested.name,
        valueId, operationId: operation.operationId };
    if (typeof name === "string" && name.length > 0)
      return evidence("named", name, null, valueId, operation.operationId, "candidate");
  }
  if (["Dyn.Tryldglobalbyname", "Dyn.Ldglobalvar", "Dyn.Ldglobalbyname"].includes(operation.kind)) {
    const name = operation.payload.values.find((item) => item.kind === "string")?.displayText;
    if (typeof name === "string" && name.length > 0)
      return evidence("named", name, null, valueId, operation.operationId, "candidate");
  }
  if (operation.kind === "Dyn.Ldobjbyname") {
    const receiver = roleValue(operation, "receiver");
    const object = receiver === null ? null : describeBaseValue(receiver, definitions, nextVisiting);
    const property = operation.payload.values.find((item) => item.kind === "string")?.displayText;
    if (object?.name !== null && object?.name !== undefined && typeof property === "string" &&
        sourcePathExpression(object.name) && sourceIdentifier(property))
      return evidence("named", `${object.name}.${property}`, null, valueId, operation.operationId, "candidate");
    if (object?.externalModuleSlot !== undefined && typeof property === "string" && sourceIdentifier(property))
      return { ...unknownBase(valueId, operation.operationId), externalModuleSlot: object.externalModuleSlot,
        externalMemberPath: [...(object.externalMemberPath ?? []), property] };
  }
  if (operation.kind === "Binding.ExternalModuleLoad" || operation.kind === "Binding.LazyModuleLoad") {
    const slotText = operation.immediates[0]?.value;
    const slot = typeof slotText === "string" && /^[0-9]+$/.test(slotText) ? Number(slotText) : null;
    return { ...unknownBase(valueId, operation.operationId),
      ...(slot !== null && Number.isSafeInteger(slot) ? { externalModuleSlot: slot } : {}) };
  }
  return unknownBase(valueId, operation.operationId);
}

function evidence(kind: ClassBaseEvidenceV1["kind"], name: string | null | undefined,
                  rawFunctionEntityKey: string | null, valueId: string, operationId: string | null,
                  certainty: ClassBaseEvidenceV1["certainty"]): ClassBaseEvidenceV1 {
  return { kind, name: name ?? null, rawFunctionEntityKey, valueId, operationId, certainty };
}
function roleValue(operation: SirOperation, role: string): string | null {
  const index = operation.operandRoles.indexOf(role);
  return index < 0 ? null : operation.operandValueIds[index] ?? null;
}
function rebase(value: PendingClassBaseEvidenceV1, valueId: string,
                operationId: string): PendingClassBaseEvidenceV1 { return { ...value, valueId, operationId }; }
function unknownBase(valueId: string, operationId: string | null): ClassBaseEvidenceV1 {
  return evidence("unknown", null, null, valueId, operationId, "unresolved");
}
function sourceIdentifier(value: string): boolean { return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(value); }
function sourcePathExpression(value: string): boolean { return value.split(".").every(sourceIdentifier); }
