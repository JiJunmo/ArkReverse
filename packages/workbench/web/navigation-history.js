export class NavigationHistory {
  constructor(limit = 100) {
    this.limit = limit;
    this.entries = [];
    this.index = -1;
  }
  save(position) {
    if (this.index >= 0) this.entries[this.index] = structuredClone(position);
  }
  push(position, force = false) {
    const copy = structuredClone(position);
    const current = this.entries[this.index];
    if (!force && current && same(current, copy)) {
      this.entries[this.index] = copy;
      return;
    }
    this.entries.splice(this.index + 1);
    this.entries.push(copy);
    if (this.entries.length > this.limit) this.entries.shift();
    this.index = this.entries.length - 1;
  }
  move(delta) {
    const next = this.index + delta;
    if (next < 0 || next >= this.entries.length) return null;
    this.index = next;
    return structuredClone(this.entries[next]);
  }
}
function same(a, b) {
  return (
    a.project === b.project &&
    a.unit === b.unit &&
    a.file === b.file &&
    a.fn === b.fn &&
    a.view === b.view
  );
}
