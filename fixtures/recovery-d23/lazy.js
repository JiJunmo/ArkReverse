import lazy { value } from './lazy-dep.mjs';
export function deferred(flag, event) {
  if (!flag) return 0;
  const before = value;
  event();
  return [before, value];
}
