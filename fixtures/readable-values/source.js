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
