import type { SirOperation } from "./model.js";

/** Only leaves whose current JS representation has no ambient-name dependency.
 * NaN/infinity and floating-bit conversions remain at their original position. */
export function isCrossBlockImmutableLeaf(operation: SirOperation): boolean {
  if (operation.operandValueIds.length) return false;
  if (["Literal.String", "Literal.Integer", "Literal.Boolean", "Literal.Null", "Literal.Undefined"].includes(operation.kind)) return true;
  return operation.kind === "Core.ConstantBits" && operation.payload.values.some(value =>
    value.kind === "constant-bits" && (value.typeId === 7 || value.typeId === 8));
}
