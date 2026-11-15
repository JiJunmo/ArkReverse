const shared = { value: 1 };
const pattern = /a+/g;
const TAG = 'BindingsFixture';
export class Example { tag() { return TAG; } }
export function writers(seed) {
  let value = seed;
  const write = next => { value = next; };
  return [write, () => value];
}
function moduleHelper(value) { return value + 1; }
class Token {}
export function moduleValues() { return [shared, pattern, moduleHelper, Token]; }
export function protectedCounter(seed, fail) {
  let total = seed;
  const read = () => total;
  try { total += 2; if (fail) throw new Error('controlled'); }
  catch (error) { total += 3; }
  return [() => ++total, read];
}
export async function suspended(seed, pause, publish) {
  let total = seed;
  const write = value => { total = value; };
  publish(write);
  await pause;
  return [() => total, () => ++total];
}
export function blocks(seed, fail) {
  const result = [];
  try {
    if (fail) throw new Error('controlled');
    { let current = seed; result.push(() => ++current); }
  } catch (error) {
    let recovered = seed + 10;
    result.push(() => ++recovered);
  }
  return result;
}
export function early(run) {
  const read = () => value;
  if (run) read();
  let value = 8;
  return read;
}
export function throwingWrite(seed, produce) {
  let value = seed;
  try { value = produce(); } catch (error) {}
  return () => value;
}
export function iterations() {
  const result = [];
  for (let i = 0; i < 3; i++) {
    const current = i;
    result.push(() => current);
  }
  return result;
}
export function rotations() {
  const result = [];
  for (let i = 0; i < 3; i++) result.push(() => i);
  return result;
}
export function mixed(seed) {
  let good = seed;
  let sharedValue = seed + 10;
  const native = () => ++good;
  const opaque = function reflected() { sharedValue++; return sharedValue + good; };
  if (!opaque.name) throw new Error('empty name');
  return [native, opaque, () => sharedValue];
}
