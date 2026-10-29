import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ArchiveError, ZipArchive } from "../src/zip.js";
import { createZip } from "./zip-fixture.js";

test("reads stored and deflated entries and verifies CRC", () => {
  const archive = ZipArchive.open(createZip([
    { name: "plain.txt", content: "plain" },
    { name: "nested/compressed.txt", content: "compressed content", deflate: true },
    { name: "empty.txt", content: "", deflate: true },
  ]));
  assert.equal(archive.read(archive.entries[0]!).toString(), "plain");
  assert.equal(archive.read(archive.entries[1]!).toString(), "compressed content");
  assert.equal(archive.read(archive.entries[2]!).length, 0);
});

test("rejects entry content whose CRC no longer matches the central directory", () => {
  const bytes = createZip([{ name: "value", content: "good" }]);
  bytes[30 + Buffer.byteLength("value")] = "b".charCodeAt(0);
  const archive = ZipArchive.open(bytes);
  assert.throws(
    () => archive.read(archive.entries[0]!),
    (error: unknown) => error instanceof ArchiveError && error.code === "ARCHIVE_INTEGRITY",
  );
});

test("rejects traversal and absolute archive paths before extraction", () => {
  for (const name of ["../escape", "safe/../../escape", "/absolute", "C:\\escape"]) {
    assert.throws(
      () => ZipArchive.open(createZip([{ name, content: "bad" }])),
      (error: unknown) => error instanceof ArchiveError && error.code === "ARCHIVE_UNSAFE_PATH",
    );
  }
});

test("enforces entry, size, and compression ratio limits", () => {
  const bytes = createZip([{ name: "large", content: "0".repeat(10_000), deflate: true }]);
  assert.throws(
    () => ZipArchive.open(bytes, { maxArchiveBytes: 20_000, maxEntries: 1, maxEntryBytes: 20_000, maxTotalBytes: 20_000, maxCompressionRatio: 2 }),
    (error: unknown) => error instanceof ArchiveError && error.code === "ARCHIVE_RATIO_LIMIT",
  );
});

test("extracts atomically and rejects symbolic links without publishing a partial directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-extract-"));
  try {
    const output = join(root, "output");
    const safe = ZipArchive.open(createZip([{ name: "folder/value.txt", content: "value" }]));
    await safe.extract(output);
    assert.equal(await readFile(join(output, "folder/value.txt"), "utf8"), "value");
    await assert.rejects(
      safe.extract(output),
      (error: unknown) => error instanceof ArchiveError && error.code === "ARCHIVE_DESTINATION_EXISTS",
    );

    const rejectedOutput = join(root, "rejected");
    const link = ZipArchive.open(createZip([{ name: "link", content: "target", unixMode: 0o120777 }]));
    await assert.rejects(
      link.extract(rejectedOutput),
      (error: unknown) => error instanceof ArchiveError && error.code === "ARCHIVE_SYMLINK",
    );
    await assert.rejects(access(rejectedOutput));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
