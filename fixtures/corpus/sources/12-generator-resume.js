function* numberGenerator(limit) {
  let index = 0;
  while (index < limit) {
    const incoming = yield index;
    index += incoming === undefined ? 1 : incoming;
  }
  return index;
}

function generatorResume(limit) {
  const iterator = numberGenerator(limit);
  const first = iterator.next();
  const second = iterator.next(2);
  const third = iterator.next(1);
  return [first.value, first.done, second.value, second.done, third.value, third.done];
}

