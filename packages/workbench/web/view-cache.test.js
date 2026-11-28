import assert from "node:assert/strict";
import test from "node:test";
import { createViewCache, viewCacheKey } from "./view-cache.js";

test("view cache stores, promotes LRU entries, and evicts by count and byte budget", () => {
  const cache = createViewCache({ maxEntries: 2, maxBytes: 2048 });
  const k1 = viewCacheKey({ projectId: "p1", unitId: "on-demand", scope: "file", targetId: "f1", view: "source" });
  const k2 = viewCacheKey({ projectId: "p1", unitId: "on-demand", scope: "file", targetId: "f2", view: "source" });
  const k3 = viewCacheKey({ projectId: "p1", unitId: "on-demand", scope: "file", targetId: "f3", view: "source" });

  assert.equal(cache.set(k1, { content: "abc" }, "p1"), true);
  assert.equal(cache.set(k2, { content: "def" }, "p1"), true);
  // Promote k1 to most-recently-used so k2 is evicted when k3 is inserted.
  assert.deepEqual(cache.get(k1), { content: "abc" });
  assert.equal(cache.set(k3, { content: "ghi" }, "p1"), true);

  assert.equal(cache.has(k1), true);
  assert.equal(cache.has(k2), false);
  assert.equal(cache.has(k3), true);

  // Oversized entries are skipped without corrupting byte accounting.
  const huge = viewCacheKey({ projectId: "p1", unitId: "on-demand", scope: "file", targetId: "huge", view: "source" });
  assert.equal(cache.set(huge, { content: "x".repeat(4000) }, "p1"), false);
  assert.equal(cache.has(huge), false);
  assert.ok(cache.bytes > 0 && cache.bytes <= 2048);
});

test("view cache invalidates by project and clears cleanly", () => {
  const cache = createViewCache();
  const a = viewCacheKey({ projectId: "p1", unitId: "u1", scope: "file", targetId: "f1", view: "source" });
  const b = viewCacheKey({ projectId: "p1", unitId: "u1", scope: "function", targetId: "fn1", view: "bytecode", pc: 12 });
  const c = viewCacheKey({ projectId: "p2", unitId: "u1", scope: "file", targetId: "f1", view: "source" });

  cache.set(a, { content: "a" }, "p1");
  cache.set(b, { content: "b" }, "p1");
  cache.set(c, { content: "c" }, "p2");
  assert.equal(cache.size, 3);

  cache.invalidateProject("p1");
  assert.equal(cache.has(a), false);
  assert.equal(cache.has(b), false);
  assert.equal(cache.has(c), true);
  assert.equal(cache.size, 1);

  cache.clear();
  assert.equal(cache.size, 0);
  assert.equal(cache.bytes, 0);
});
