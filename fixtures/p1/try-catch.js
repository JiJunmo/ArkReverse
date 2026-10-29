function guardedDivide(divisor) {
  try {
    if (divisor === 0) {
      throw new Error("division by zero");
    }
    return 10 / divisor;
  } catch (error) {
    return -1;
  }
}

guardedDivide(0);
