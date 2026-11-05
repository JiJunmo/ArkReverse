export function readReservedProperty(value) { return value.__ark_thisValue; }
export function readReservedFunctionProperty(value) { return value.__ark_funcObj; }
export function readReservedTargetProperty(value) { return value.__ark_newTarget; }
export function literalTemplate() {
  return `text
tmp0 = void 0;
tmp1 = tmp0;
phi0 = tmp1;
end`;
}
export function interpolate(value) { return `${value.label}:${value.count}`; }
export function effectfulCondition(action) {
  let value;
  if (action()) { value = action(); } else { value = 9; }
  return value;
}
export function optional(value) { return value?.parameters?.dispatcherName; }
