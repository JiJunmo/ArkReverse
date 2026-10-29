function getterOrder(seed) {
  const events = [];
  const target = {
    current: seed,
    get value() {
      events.push(this.current);
      this.current += 1;
      return this.current;
    },
  };
  const first = target.value;
  const second = target.value;
  return { events, first, second, final: target.current };
}

