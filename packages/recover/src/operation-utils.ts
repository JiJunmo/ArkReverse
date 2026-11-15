import type { SirFunction, SirOperation } from "@arkreverse/sir";
import type { RecoveryContextV1 } from "./context.js";

/** All function bodies sharing the environment captured by a creation event. */
export function createCreationTargetResolver(context: RecoveryContextV1): (operation: SirOperation) => readonly string[] {
  const classes = new Map(context.classBuffers.map(buffer => [buffer.rawEntityKey, buffer]));
  const literals = new Map(context.literalArrays.map(buffer => [buffer.rawEntityKey, buffer]));
  return operation => {
    const keys = operation.payload.values.flatMap(value => value.kind === "function" && value.rawEntityKey ? [value.rawEntityKey] : []);
    const literal = operation.payload.values.find(value => value.kind === "literal-array");
    if (operation.kind === "Definition.Class" && literal?.rawEntityKey)
      keys.push(...(classes.get(literal.rawEntityKey)?.methods.map(method => method.rawFunctionEntityKey) ?? []));
    if (operation.kind === "Definition.ObjectFromBuffer" && literal?.rawEntityKey)
      for (const property of literals.get(literal.rawEntityKey)?.objectProperties ?? [])
        if (property.kind === "method" || property.kind === "getter" || property.kind === "setter") keys.push(property.rawFunctionEntityKey);
    return [...new Set(keys)];
  };
}

export function roleValue(operation: SirOperation, role: string): string {
  const index = operation.operandRoles.indexOf(role);
  if (index < 0) throw new Error(`Operation ${operation.operationId} has no ${role} operand.`);
  return operation.operandValueIds[index]!;
}
export function callArgumentValueIds(operation: SirOperation): string[] {
  const argumentsByIndex = operation.operandRoles.flatMap((role, operandIndex) => {
    const match = /^argument([0-9]+)$/.exec(role);
    return match === null ? [] : [{ index: Number(match[1]), valueId: operation.operandValueIds[operandIndex]! }];
  }).sort((left, right) => left.index - right.index);
  if (argumentsByIndex.some((item, index) => item.index !== index))
    throw new Error(`Call ${operation.operationId} has a non-contiguous argument role inventory.`);
  return argumentsByIndex.map((item) => item.valueId);
}
export function unsignedImmediate(operation: SirOperation, index: number, label: string): number {
  const text = operation.immediates[index]?.value;
  if (text === undefined || !/^[0-9]+$/.test(text)) throw new Error(`${operation.operationId} has no ${label}.`);
  const value = Number(text);
  if (!Number.isSafeInteger(value)) throw new Error(`${operation.operationId} ${label} is too large.`);
  return value;
}
export function payloadString(operation: SirOperation): string {
  const payload = operation.payload.values.find((item) => item.kind === "string");
  if (payload === undefined) throw new Error(`Operation ${operation.operationId} has no string payload.`);
  return payload.displayText;
}
export function observable(operation: SirOperation): boolean {
  const effect = operation.effects;
  return effect.reads.length > 0 || effect.writes.length > 0 || effect.mayInvokeUserCode || effect.mayThrow ||
    effect.maySuspend || effect.allocatesIdentity || effect.orderBarrier;
}
export function resultDefinitions(fn: SirFunction): Map<string, SirOperation> {
  return new Map(fn.operations.flatMap((operation) => operation.resultValueIds.map((id) => [id, operation] as const)));
}
export function onlyControlAndDeadPhiUses(fn: SirFunction, valueId: string, controlOperationId: string): boolean {
  const users = fn.values.find((value) => value.valueId === valueId)?.userOperationIds ?? [];
  if (!users.includes(controlOperationId)) return false;
  return users.every((id) => {
    if (id === controlOperationId) return true;
    const operation = fn.operations.find((item) => item.operationId === id);
    return operation?.kind === "Core.Phi" && operation.resultValueIds.every((result) =>
      (fn.values.find((value) => value.valueId === result)?.userOperationIds.length ?? 0) === 0);
  });
}
export function isI64Zero(operation: SirOperation): boolean {
  const payload = operation.payload.values.find((item) => item.kind === "constant-bits");
  return operation.kind === "Core.ConstantBits" && payload?.typeId === 11 && /^0+$/.test(payload.bitsHex);
}
