function loopClosureCells(count) {
  const readers = [];
  for (let index = 0; index < count; index += 1) {
    readers.push(function readIteration() {
      return index;
    });
  }
  const values = [];
  for (let index = readers.length - 1; index >= 0; index -= 1) {
    values.push(readers[index]());
  }
  return values;
}

