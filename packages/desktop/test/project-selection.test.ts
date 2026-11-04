import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { automaticProjectForImport, firstUsableRecentProject } from "../src/main/project-selection.js";

test("selects the first recent directory that is an ArkReverse project", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-project-selection-"));
  try {
    const missing = join(root, "Missing.arkr");
    const invalid = join(root, "Invalid.arkr");
    const valid = join(root, "Valid.arkr");
    await mkdir(invalid); await mkdir(valid);
    await writeFile(join(valid, "project.json"), "{}");
    assert.equal(await firstUsableRecentProject([missing, invalid, valid]), valid);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("does not reuse a historical project based only on an input path without content evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-direct-import-"));
  try {
    const first = await automaticProjectForImport("/samples/Wallet.hap", root);
    assert.deepEqual(first, { path: join(root, "ArkReverse Projects", "Wallet.arkr"),
      name: "Wallet", create: true });
    await mkdir(join(first.path, "runs"), { recursive: true });
    await writeFile(join(first.path, "project.json"), JSON.stringify({ settings: {} }));
    await writeFile(join(first.path, "runs", "completed.json"), JSON.stringify({
      config: { inputPath: "/samples/Wallet.hap" },
    }));
    assert.deepEqual(await automaticProjectForImport("/samples/Wallet.hap", root), { path: join(root, "ArkReverse Projects", "Wallet-2.arkr"), name: "Wallet-2", create: true });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("does not mix a different HAP with an existing project that has the same filename", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-direct-identity-"));
  try {
    const existing = join(root, "ArkReverse Projects", "entry.arkr");
    await mkdir(existing, { recursive: true });
    await writeFile(join(existing, "project.json"), JSON.stringify({
      settings: { initialInputPath: "/apps/first/entry.hap" },
    }));
    assert.deepEqual(await automaticProjectForImport("/apps/second/entry.hap", root), {
      path: join(root, "ArkReverse Projects", "entry-2.arkr"), name: "entry-2", create: true,
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("does not overwrite a non-project directory with the desired name", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-direct-collision-"));
  try {
    await mkdir(join(root, "ArkReverse Projects", "Wallet.arkr"), { recursive: true });
    assert.deepEqual(await automaticProjectForImport("/samples/Wallet.hap", root), {
      path: join(root, "ArkReverse Projects", "Wallet-2.arkr"), name: "Wallet-2", create: true,
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});
