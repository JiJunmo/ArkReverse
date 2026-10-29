function tryCatch(value, rethrow) {
  try {
    if (value < 0) throw new Error("negative:" + value);
    return value * 2;
  } catch (error) {
    if (rethrow) throw error;
    return "caught:" + error.message;
  }
}

