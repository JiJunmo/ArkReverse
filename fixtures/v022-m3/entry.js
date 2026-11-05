import './setup';
import DefaultThing from './dependency';
import { twice as compute } from './dependency';
import * as utils from './dependency';
import { current as live, setCurrent } from './state';
export { twice as forwarded } from './dependency';
export * from './stars';
export function evaluate(value) { return compute(value); }
export function snapshot(change) { const previous = live; change(); return previous; }
export function read() { return live; }
export function change(value) { setCurrent(value); }
export function namespace() { return utils; }
export function make() { return new DefaultThing(); }
export default class Entry {
  value(input) { return compute(input); }
}
export { evaluate as aliasEvaluate };
