function classifyNumber(value) {
  if (Object.is(value, -0)) return "negative-zero";
  if (Number.isNaN(value)) return "nan";
  if (value === Infinity) return "positive-infinity";
  if (value === -Infinity) return "negative-infinity";
  return value * 3 + 1;
}

