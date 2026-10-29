function finallyReturnOverride(value) {
  try {
    if (value === 0) throw new Error("zero");
    return "try:" + value;
  } catch (error) {
    return "catch:" + error.message;
  } finally {
    if (value < 0) return "finally:" + value;
  }
}

