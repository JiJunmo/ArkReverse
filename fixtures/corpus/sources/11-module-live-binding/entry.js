import { value, bump } from "./counter.js";

export function moduleLiveBinding() {
  const before = value;
  const returned = bump();
  const after = value;
  return [before, returned, after];
}

