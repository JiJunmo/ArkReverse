export function viewCacheKey({ projectId, unitId, scope, targetId, view, pc = null }) {
  return JSON.stringify([projectId ?? "", unitId ?? "", scope ?? "", targetId ?? "", view ?? "", pc ?? null]);
}

function estimateResultBytes(value) {
  if (value == null || typeof value !== "object") return 64;
  let bytes = 256;
  if (typeof value.content === "string") bytes += value.content.length * 2;
  if (value.navigation) bytes += Math.min(1024 * 1024, JSON.stringify(value.navigation).length * 2);
  if (value.mapping) bytes += Math.min(1024 * 1024, JSON.stringify(value.mapping).length * 2);
  if (value.graph) bytes += Math.min(1024 * 1024, JSON.stringify(value.graph).length * 2);
  return bytes;
}

export function createViewCache({ maxEntries = 64, maxBytes = 32 * 1024 * 1024 } = {}) {
  const entries = new Map();
  let totalBytes = 0;

  const evictKey = (key) => {
    const existing = entries.get(key);
    if (existing === undefined) return false;
    entries.delete(key);
    totalBytes -= existing.bytes;
    return true;
  };

  return {
    get size() {
      return entries.size;
    },
    get bytes() {
      return totalBytes;
    },
    has(key) {
      return entries.has(key);
    },
    get(key) {
      const entry = entries.get(key);
      if (entry === undefined) return undefined;
      entries.delete(key);
      entries.set(key, entry);
      return entry.value;
    },
    set(key, value, projectId = null) {
      const bytes = estimateResultBytes(value);
      if (bytes > maxBytes) {
        evictKey(key);
        return false;
      }
      evictKey(key);
      entries.set(key, { value, bytes, projectId });
      totalBytes += bytes;
      while (entries.size > maxEntries || totalBytes > maxBytes) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        evictKey(oldestKey);
      }
      return true;
    },
    delete(key) {
      return evictKey(key);
    },
    invalidateProject(projectId) {
      if (projectId == null) return;
      for (const [key, entry] of [...entries.entries()]) {
        if (entry.projectId === projectId) evictKey(key);
      }
    },
    clear() {
      entries.clear();
      totalBytes = 0;
    },
  };
}
