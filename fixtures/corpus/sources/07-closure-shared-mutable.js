function closureSharedMutable(seed) {
  let value = seed;
  function add(amount) {
    value += amount;
    return value;
  }
  function read() {
    return value;
  }
  return [read(), add(2), read(), add(-1), read()];
}

