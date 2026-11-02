import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CodeCacheStore, StorageError, type CodeCacheValueV1 } from "../src/index.js";

test("final source cache commits atomically, verifies disk data and bounds its memory LRU", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-code-cache-"));
  try {
    const store = new CodeCacheStore(root, { memoryEntries: 1, memoryBytes: 1024 * 1024 });
    const first = value("a", "one");
    await store.put(first);
    assert.equal((await store.get(first.cacheKey))?.tier, "memory");
    store.clearMemory();
    const textOnly = await store.getText(first.cacheKey);
    assert.equal(textOnly?.tier, "disk");
    assert.equal(textOnly?.text, "one");
    assert.equal(textOnly?.sourceUnitKey, first.sourceUnitKey);
    const cold = await store.get(first.cacheKey);
    assert.equal(cold?.tier, "disk");
    assert.deepEqual(cold?.value, first);
    assert.equal((await store.get(first.cacheKey))?.tier, "memory");

    const second = value("b", "two");
    await store.put(second);
    assert.equal((await store.getText(second.cacheKey))?.tier, "memory");
    assert.equal((await store.get(first.cacheKey))?.tier, "disk");
    await assert.rejects(store.put({ ...first, text: "changed" }),
      (error) => error instanceof StorageError && error.code === "CODE_CACHE_KEY_CONFLICT");

    const files = await readdir(join(root, "code-cache"), { recursive: true });
    assert.ok(files.some((item) => item.endsWith("source.js")));
    assert.ok(files.some((item) => item.endsWith("metadata.json.br")));
    assert.ok(files.every((item) => !/(raw|cfg|sir|ast)/i.test(item)));
  } finally { await rm(root, { recursive: true, force: true }); }
});

function value(hex: string, text: string): CodeCacheValueV1 {
  return { schemaVersion: 1, kind: "final-source-cache-value",
    cacheKey: `code-cache:v1:sha256:${hex.repeat(64)}`,
    sourceUnitKey: `source-unit:v1:sha256:${hex.repeat(64)}`,
    sourceId: `sha256:${hex.repeat(64)}`, text,
    metadata: { mappings: [[0, text.length]], quality: { status: "complete" }, diagnostics: [] } };
}
