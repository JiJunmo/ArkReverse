export function iterate(list, visit) {
  const output = [];
  for (const item of list) {
    if (visit(item)) output.push(item);
  }
  return output;
}
export function abrupt(list, visit, mode) {
  const output = [];
  for (const item of list) {
    if (mode === 'continue' && item === 1) continue;
    visit(item);
    if (mode === 'return') return item;
    if (mode === 'break') break;
    output.push(item);
  }
  return output;
}
export function nested(left, right, visit) {
  const output = [];
  outer: for (const a of left) {
    for (const b of right) {
      visit(a, b);
      if (b === 2) continue outer;
      output.push(a + b);
    }
  }
  return output;
}
export function catches(step) {
  let value = 0;
  try { value += step('a'); } catch (error) { value += step(error); }
  try { value += step('b'); } catch (error) { value += step(error); }
  return value;
}
export function protectedLoops(step) {
  let value = 0;
  for (let a = 0; a < 3; a++) {
    try { value += step(a); } catch (error) { value += step(error); }
    for (let b = 0; b < 2; b++) {
      if (a === 1 && b === 0) continue;
      if (a === 2) break;
      value += b;
    }
  }
  return value;
}
export function finalizers(step, mode) {
  try {
    try {
      step('body');
      if (mode) return step('return');
      step('tail');
    } finally { step('inner'); }
  } finally { step('outer'); }
  return 9;
}
export function sharedFinally(step) {
  try {
    try { step('body'); } finally { step('inner'); }
  } finally { step('outer'); }
  return 5;
}
export function routedFinally(step) {
  let value = 1;
  try {
    value = 2;
    step('a');
    value = 3;
    step('b');
  } finally { step(value); }
  return value;
}
