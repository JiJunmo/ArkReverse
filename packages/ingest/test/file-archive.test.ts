import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { FileArchive } from "../src/file-archive.js";
import { createZip } from "./zip-fixture.js";

test("seekable archive reads only requested entries with CRC, limits and local header validation", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-file-zip-")), file = join(root, "package.hap");
  try {
    const bytes = createZip([{ name: "a.txt", content: "original", deflate: true }, { name: "b.txt", content: "other" }]);
    await writeFile(file, bytes); const archive = await FileArchive.open(file);
    assert.equal(archive.entries.length, 2); assert.equal((await archive.read(archive.entries[0]!, 100)).toString(), "original");
    await assert.rejects(archive.read(archive.entries[0]!, 2), /read budget/);
    const corrupt = Buffer.from(bytes); corrupt[30] = 120; await writeFile(file, corrupt);
    await assert.rejects(archive.read(archive.entries[0]!, 100), /filename differs/);
    assert.equal((await archive.read(archive.entries[1]!, 100)).toString(), "other");
    if (await trySymlink(process.platform === "win32" ? root : file, join(root, "link.hap"))) {
      await assert.rejects(FileArchive.open(join(root, "link.hap")));
    }
    await writeFile(file, createZip([{ name: "../escape", content: "bad" }])); await assert.rejects(FileArchive.open(file), /[Uu]nsafe|[Tt]raversal/);
    await writeFile(file, bytes.subarray(0, bytes.length - 1)); await assert.rejects(FileArchive.open(file), /end record/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

async function trySymlink(target: string, path: string): Promise<boolean> {
  try {
    await symlink(target, path, process.platform === "win32" ? "junction" : undefined);
    return true;
  } catch (error) {
    if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") return false;
    throw error;
  }
}
