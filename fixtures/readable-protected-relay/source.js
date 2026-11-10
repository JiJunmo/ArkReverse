export function writeResource(io, path, content) {
  try {
    const file = io.open(path, io.mode.CREATE | io.mode.WRITE_ONLY);
    try {
      io.write(file.fd, content);
    } finally {
      io.close(file);
    }
  } catch (error) {
  }
}

export function routeResource(use, work, recover) {
  try {
    if (!use) return null;
    work();
  } catch (error) {
    recover(error);
  }
  return null;
}

export function nestedCleanup(work, recover, cleanup) {
  try {
    try {
      work();
    } catch (error) {
      recover(error);
    }
  } finally {
    cleanup();
  }
  return null;
}
