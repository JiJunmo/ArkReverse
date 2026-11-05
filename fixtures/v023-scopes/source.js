const TAG = "ScopeFixture";

class a12 {
  constructor(label) { this.label = label; }

  make(seed) {
    let state = seed;
    const owner = this;
    const callback = (delta) => { state += delta; return [owner.label, state]; };
    state += 1;
    return [callback, () => state];
  }

  register(bus, seed) {
    let count = seed;
    const listener = (delta) => { count += delta; return count; };
    bus.on(listener);
    return () => bus.off(listener);
  }

  mixedThis(value) {
    const arrow = () => this.label + value;
    const ordinary = function (suffix) { return this.label + suffix; };
    return [arrow, ordinary];
  }
}

export { a12 as PublicClass };
export default a12;
export function moduleTag() { return TAG; }

export function ordinaryTry(prefix, body, recover) {
  prefix();
  try {
    body(); body(); body(); body(); body(); body();
    body(); body(); body(); body(); body(); body();
    return "ok";
  } catch (error) {
    return recover(error);
  }
}
