export function nested(limit, visit) {
  let total = 0;
  outer: for (let i = 0; i < limit; i += 1) {
    for (let j = 0; j < limit; j += 1) {
      const decision = visit(i, j);
      if (decision === 'outer') continue outer;
      if (decision === 'stop') break outer;
      if (decision === 'inner') break;
      if (decision === 'skip') continue;
      total += i + j;
    }
  }
  return total;
}
export function repeated(test, visit) {
  let count = 0;
  while (test()) {
    visit(count);
    count += 1;
  }
  return count;
}
export function sequential(left, right) {
  let value = 0;
  while (left()) value += 1;
  while (right()) value += 2;
  return value;
}
export function bottom(test, visit) {
  let count = 0;
  do { visit(count); count += 1; } while (test());
  return count;
}
export function tails(input, visit) {
  if (input < 0) return visit('early');
  if (input > 5) visit('high');
  else if (input > 2) visit('middle');
  else visit('low');
  visit('tail');
  return input;
}
export function branchCapture(flag, seed) {
  if (flag) {
    let value = seed;
    return delta => { value += delta; return value; };
  }
  return null;
}
export function loopCapture(count) {
  const callbacks = [];
  for (let i = 0; i < count; i += 1) {
    let value = i;
    callbacks.push(delta => { value += delta; return value; });
  }
  return callbacks;
}
export function sharedCapture(count) {
  let value = 0;
  const callbacks = [];
  for (let i = 0; i < count; i += 1) callbacks.push(delta => { value += delta; return value; });
  return callbacks;
}
export class Parent {
  constructor(...args) {
    this.values = args;
    if (args[0] === 'replace') return { values: args, replaced: true };
    if (args[0] === 'throw') throw args[1];
  }
}
export class Derived extends Parent {
  constructor(...args) { super(...args); this.ready = true; }
}
