// Held-out compiler combinations: owned code, no production application names.
export class Ledger {
  constructor(prefix) { this.prefix = prefix; }
  get label() { return this.prefix; }
  makeReader(start) {
    let count = start;
    return async function (read, fail) {
      try {
        const item = await read();
        count += item?.delta ?? 1;
        if (fail) throw new Error("requested");
        return { count, label: item?.label ?? "empty" };
      } catch (error) {
        return { count, error: error.message };
      }
    };
  }
}
export function scan(iterable, visit) {
  let total = 0;
  try {
    for (const item of iterable) {
      if (!visit(item)) break;
      total += item;
    }
  } finally { visit("cleanup"); }
  return total;
}
export function build(flag, object, factory) {
  const method = object.method;
  const value = flag ? object.left : object.right;
  return { result: Reflect.apply(method, object, [value]), fallback: factory?.() ?? "none" };
}
