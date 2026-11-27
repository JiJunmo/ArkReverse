import assert from "node:assert/strict";
import test from "node:test";
import { AssetStore } from "../src/store.js";

test("scan checkpoints and asset rows move together and survive a pause", () => {
  const store = new AssetStore(":memory:");
  try {
    store.start("current", false);
    store.setTotal("current", 2);
    const asset = { id: "a", kind: "configuration" as const, address: "https://example.test", fileId: "f", path: "network.json", pointer: "/url", contentHash: "digest" };
    store.commit("current", [asset], 1, 0);
    store.finish("current", "paused");
    store.start("current", false);
    store.commitConfiguration("current", [asset], 0);
    assert.equal(store.status("current")?.checked, 1);
    assert.equal(store.status("current")?.configDone, true);
    assert.deepEqual(store.list("current", "configuration", "EXAMPLE.TEST", null, 5).items, [asset]);
    assert.deepEqual(store.list("different", "configuration", "", null, 5).items, []);
    store.start("current", true);
    assert.equal(store.status("current")?.checked, 0);
    assert.equal(store.list("current", "configuration", "", null, 5).items.length, 0);
  } finally { store.close(); }
});
