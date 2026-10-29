import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { ArtifactStore, StorageError } from "../src/index.js";

test("content-addressed objects deduplicate bytes and export verified data", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-artifacts-"));
  try {
    const store = new ArtifactStore(root);
    const firstInput = join(root, "first.hap");
    const secondInput = join(root, "second.hap");
    await writeFile(firstInput, "same bytes");
    await writeFile(secondInput, "same bytes");

    const first = await store.putFile(firstInput);
    const second = await store.putFile(secondInput);
    assert.deepEqual(second, first);
    assert.equal(await readFile(store.objectPath(first.objectHash), "utf8"), "same bytes");
    assert.equal((await readdir(join(root, "tmp", "objects"))).length, 0);

    const destination = join(root, "exports", "copy.hap");
    await store.export(first, destination);
    assert.equal(await readFile(destination, "utf8"), "same bytes");
    await assert.rejects(() => store.export(first, destination), (error: unknown) => {
      assert.equal((error as StorageError).code, "EXPORT_EXISTS");
      return true;
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("object identities reject malformed hashes and detect tampering", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-integrity-"));
  try {
    const store = new ArtifactStore(root);
    assert.throws(() => store.objectPath("sha256:../../escape" as never), (error: unknown) => {
      assert.equal((error as StorageError).code, "OBJECT_HASH_INVALID");
      return true;
    });
    const ref = await store.putBytes(Buffer.from("original"));
    await chmod(store.objectPath(ref.objectHash), 0o600);
    await writeFile(store.objectPath(ref.objectHash), "changed", { mode: 0o600 });
    await assert.rejects(() => store.verify(ref), (error: unknown) => {
      assert.match((error as StorageError).code, /^OBJECT_(SIZE|HASH)_MISMATCH$/);
      return true;
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
