export function snapshot(target) {
  const method = target.method;
  const argument = target.argument;
  return Reflect.apply(method, target, [argument]);
}
export function ordered(target, action) {
  const first = target.first;
  const second = target.second;
  return action(first === second);
}
export function literal(target) { return { left: target.left, right: target.right }; }
export function partial(target, observe) {
  let result;
  try { result = { left: 1 }; result.right = target.value; }
  catch (error) { observe(result); }
  return result;
}
export function caught(action) {
  let result = 7;
  try { result = action(); } catch (error) {}
  return result;
}
export function retained(target) { target.first; return target.second; }
export function captured(seed) { return delta => { seed += delta; return seed; }; }
export async function suspended(action, events) {
  const length = events.length;
  await action();
  return length;
}
export function optional(action, target) {
  const value = action();
  return target?.(value);
}

// ABI-looking property keys are user data, never hidden parameter references.
export function reservedProperties(value) {
  return [value.__ark_thisValue, value.this, value.__ark_funcObj, value.__ark_newTarget];
}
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
export function optionalProperty(value) { return value?.parameters?.dispatcherName; }
export function readKey(object, key) { return object[key]; }
export function readFirst(object) { return object[0]; }
export function writeKey(object, key, value) { object[key] = value; return object[key]; }
