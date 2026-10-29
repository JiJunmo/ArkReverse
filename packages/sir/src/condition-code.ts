/**
 * Stable names for AbcKit's public AbckitIsaApiDynamicConditionCode enum.
 * Numeric values are copied from the profile-locked isa_dynamic.h; snapshots retain
 * the numeric value so an unknown future value can never be silently reinterpreted.
 */
export const DYNAMIC_CONDITION_CODE_NAMES = Object.freeze({
  1: "eq",
  2: "ne",
  3: "lt",
  4: "le",
  5: "gt",
  6: "ge",
  7: "b",
  8: "be",
  9: "a",
  10: "ae",
  11: "tst_eq",
  12: "tst_ne",
} as const);

export type DynamicConditionCode = keyof typeof DYNAMIC_CONDITION_CODE_NAMES;
export type DynamicConditionName = (typeof DYNAMIC_CONDITION_CODE_NAMES)[DynamicConditionCode];

export function dynamicConditionName(code: number): DynamicConditionName | null {
  return DYNAMIC_CONDITION_CODE_NAMES[code as DynamicConditionCode] ?? null;
}
