import { counter, bump } from './dep.mjs';
import * as dep from './dep.mjs';
export function readTwice(event) {
  const before = counter;
  event();
  return [before, counter, dep.counter];
}
export function branch(flag) { return flag ? counter : 0; }
export function cycleRead() { return counter; }
export function invokeBump() { bump(); return counter; }
