const TAG = "BindingsFixture";

export function early(invoke) {
  const read = () => value;
  if (invoke) read();
  let value = 8;
  return read;
}

export function writers(seed) {
  let value = seed;
  const write = (next) => { value = next; };
  return [write, () => value];
}

export class Example {
  tag() { return TAG; }
}
