export function crossTransfers(list, visit, mode) {
  const output = [];
  outer: for (let a = 0; a < 3; a++) {
    for (const b of list) {
      visit(a, b);
      if (b === 2 && mode === 'continue') continue outer;
      if (b === 2 && mode === 'break') break outer;
      output.push(a + b);
    }
    visit(a, -1);
  }
  return output;
}

// Explicit local guards make this SDK's duplicated return-path cleanup benign.
// Keep these real source statements in the output; do not assume arbitrary user
// cleanup is idempotent. Original divergent fixtures remain unchanged.
export function guardedReturn(step, mode) {
  let innerDone = false;
  let outerDone = false;
  try {
    try {
      step('body');
      if (mode) return step('return');
      step('tail');
    } finally {
      if (!innerDone) { innerDone = true; step('inner'); }
    }
  } finally {
    if (!outerDone) { outerDone = true; step('outer'); }
  }
  return 9;
}
