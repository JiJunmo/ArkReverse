export function loopCatch(limit, head, work, recover, tail) {
  let total = 0;
  for (let i = 0; i < limit; i += 1) {
    head(i);
    try { total += work(i, 0); total += work(i, 1); }
    catch (error) { recover(error); }
    tail(i);
  }
  return total;
}
export function nestedCatch(work, inner, outer) {
  try {
    try { return work(); }
    catch (error) { return inner(error); }
  } catch (error) { return outer(error); }
}
export function cleanup(work, finish) {
  try { work(); } finally { finish(); }
}
export function completion(work, finish) {
  try { return work(); } finally { const value = finish(); if (value !== undefined) return value; }
}
export function loopCompletion(steps, work, finish, tail) {
  for (let i = 0; i < steps; i += 1) {
    try {
      const kind = work(i);
      if (kind === 'continue') continue;
      if (kind === 'break') break;
    } finally { finish(i); }
    tail(i);
  }
}
export async function asyncCompletion(work, finish) {
  try { return await work(); }
  finally { const value = await finish(); if (value !== undefined) return value; }
}
export function iterate(iterable, visit) {
  for (const value of iterable) { if (!visit(value)) break; }
}
export function updates(seed) {
  return [() => ++seed, () => seed--, () => seed, () => --seed];
}
export function numeric(value) { return +value; }
