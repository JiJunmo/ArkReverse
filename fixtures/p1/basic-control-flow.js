function sum(limit) {
  let total = 0;
  for (let index = 0; index < limit; index++) {
    total += index;
  }
  return total;
}

class Counter {
  constructor(value) {
    this.value = value;
  }

  increment(step) {
    if (step > 0) {
      this.value += step;
    }
    return this.value;
  }
}

const counter = new Counter(sum(5));
counter.increment(2);
