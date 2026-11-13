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
