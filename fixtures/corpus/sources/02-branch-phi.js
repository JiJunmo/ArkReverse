function branchPhi(flag, left, right) {
  let selected;
  if (flag) {
    selected = left + 1;
  } else {
    selected = right - 1;
  }
  return selected * 2;
}

