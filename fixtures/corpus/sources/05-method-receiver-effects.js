function methodReceiverEffects(seed) {
  const events = [];
  const receiver = {
    value: seed,
    add(amount) {
      events.push("method:" + this.value + ":" + amount);
      this.value += amount;
      return this.value;
    },
  };
  function argument() {
    events.push("argument");
    return 3;
  }
  const result = receiver.add(argument());
  return { events, result, value: receiver.value };
}

