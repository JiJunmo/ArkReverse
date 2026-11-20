export class Accessors {
  constructor(value) { this.value = value; }
  get amount() { return this.value; }
  set amount(next) { this.value = next; }
  static get limit() { return this._limit; }
  static set limit(next) { this._limit = next; }
  static compute(value) { return value + 2; }
  regular() { return this.value + 1; }
}
export class Ordinary {
  amount() { return 19; }
}
export function recursiveAndShared() {
  const self = function count(value) { return value > 0 ? 1 + count(value - 1) : 0; };
  return [self, self];
}

globalThis.creationEvents = [];
export class Parent {
  constructor(replace, callback) {
    let early;
    try { callback(); } catch (error) { early = error.name; }
    if (replace) return { value: 7, early };
    this.value = 3;
    this.early = early;
  }
  amount(input) { return this.value + input; }
}
globalThis.creationEvents.push("parent-created");
export class Child extends Parent {
  constructor(replace) {
    const callback = () => this.value;
    super(replace, callback);
    this.callback = callback;
  }
  amount(input) { return super.amount(input) * 2; }
  readParent() { return super.amount; }
  lookup(key) { return super[key]; }
  writeParent(value) { return super.extra = value; }
  writeNamed(key, value) { return super[key] = value; }
  writeBlocked(value) { return super.blocked = value; }
  collect(...values) { return values.length; }
}
globalThis.creationEvents.push("child-created");
export class ForwardDefault extends Parent {}
