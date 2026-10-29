class BaseCounter {
  constructor(value) {
    this.value = value;
  }

  read() {
    return this.value;
  }
}

class DerivedCounter extends BaseCounter {
  constructor(value) {
    super(value + 1);
  }

  read() {
    return super.read() * 2;
  }
}

function classPrototype(value) {
  const instance = new DerivedCounter(value);
  return {
    derived: instance instanceof DerivedCounter,
    inherited: instance instanceof BaseCounter,
    prototype: Object.getPrototypeOf(instance) === DerivedCounter.prototype,
    value: instance.read(),
  };
}

