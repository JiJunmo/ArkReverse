export function dynamicReplacement(target, observe) {
  Object.defineProperty(target, 'amount', { get() { return 1; }, configurable: true });
  observe(target.amount);
  Object.defineProperty(target, 'amount', { value: 8, configurable: true });
  return target.amount;
}
export class Mutable {
  get amount() { return 2; }
}
export function classReplacement(observe) {
  observe(new Mutable().amount);
  Object.defineProperty(Mutable.prototype, 'amount', { value: 9, configurable: true });
  return new Mutable().amount;
}
