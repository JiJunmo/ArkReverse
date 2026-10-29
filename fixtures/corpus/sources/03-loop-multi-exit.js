function loopMultiExit(limit, stopAt) {
  let total = 0;
  let index = 0;
  while (index < limit) {
    if (index === stopAt) break;
    if ((index % 2) === 0) {
      total += index;
    }
    index += 1;
  }
  return { index, total };
}

