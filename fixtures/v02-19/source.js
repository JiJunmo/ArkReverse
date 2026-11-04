export function bits(left, right) {
  return [left & right, left | right, left ^ right, left << right, left >> right, left >>> right];
}

export function sharedCondition(left, right, observe) {
  const comparison = left < right;
  observe(comparison);
  if (comparison) return comparison;
  return comparison;
}

export function logicalCondition(value, observe) {
  const result = value !== null && value !== undefined;
  observe(result);
  return result ? value : "missing";
}

export function capture(seed) {
  return function update(delta) {
    seed = seed + delta;
    return seed;
  };
}

export class ForwardAll extends globalThis.V19Base {}
