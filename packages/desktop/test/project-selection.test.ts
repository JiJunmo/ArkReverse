import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { inputContentIdentity } from "@arkreverse/application";
import { automaticProjectForImport, firstUsableRecentProject } from "../src/main/project-selection.js";

async function ownedProject(path: string, input: string, prepared = true) {
  await mkdir(join(path, ".arkreverse"), { recursive: true });
  await writeFile(join(path, "project.json"), JSON.stringify({ projectId: "id", name: "Owned", settings: {} }));
  const identity = await inputContentIdentity(input);
  await writeFile(join(path, "state.json"), JSON.stringify({ occurrences: [{ sourcePath: input, artifactId: identity }], artifacts: { [identity]: { artifactId: identity } } }));
  await mkdir(join(path, "objects/sha256", identity.slice(7,9)), { recursive: true });
  await writeFile(join(path, "objects/sha256", identity.slice(7,9), identity.slice(7)), "present");
  if (prepared) await writeFile(join(path, ".arkreverse/headless-context.json"), JSON.stringify({ projectId: "id",
    artifacts: [{ abcArtifactId: identity, catalogArtifactId: identity, recoveryContextArtifactId: identity }] }));
}

test("selects an existing recent project and defaults new analysis to the input's sibling directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-project-location-"));
  try {
    const input = join(root, "Wallet.hap"); await writeFile(input, "owned");
    await mkdir(join(root, "Documents")); await writeFile(join(root, "Documents", "ArkReverse Projects"), "not a directory");
    const plan = await automaticProjectForImport(input, join(root, "Documents"));
    assert.deepEqual(plan, { path: join(root, "Wallet.arkr"), name: "Wallet", create: true, analyze: true });
    assert.equal(await firstUsableRecentProject([plan.path]), null);
    await ownedProject(plan.path, input);
    assert.equal(await firstUsableRecentProject([join(root, "missing"), plan.path]), plan.path);
    assert.deepEqual(await automaticProjectForImport(input, root), { path: plan.path, name: "Owned", create: false, analyze: false });
    await writeFile(input, "new version at same path");
    assert.equal((await automaticProjectForImport(input, root)).path, join(root, "Wallet-2.arkr"));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("finds matching suffixed and custom projects before allocating an earlier free name", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-project-rediscovery-"));
  try {
    const input = join(root, "entry.hap"); await writeFile(input, "same");
    const existing = join(root, "entry-2.arkr"); await ownedProject(existing, input);
    await ownedProject(join(root, "entry.arkr"), input, false);
    assert.equal((await automaticProjectForImport(input, root)).path, existing);
    const custom = join(root, "outside", "Renamed.arkr"); await mkdir(join(root, "outside")); await rename(existing, custom);
    assert.equal((await automaticProjectForImport(input, root, [custom])).path, custom);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("reuses content-verified legacy central projects and retries incomplete analysis, without trusting path-only data", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-project-legacy-"));
  try {
    const input = join(root, "entry.hap"); await writeFile(input, "same");
    const old = join(root, "ArkReverse Projects", "entry.arkr"); await ownedProject(old, input, false);
    assert.deepEqual(await automaticProjectForImport(input, root), { path: old, name: "Owned", create: false, analyze: true });
    await writeFile(join(old, "state.json"), JSON.stringify({ occurrences: [], artifacts: {} }));
    await writeFile(join(old, "project.json"), JSON.stringify({ settings: { initialInputPath: input } }));
    assert.equal((await automaticProjectForImport(input, root)).create, true);
    await mkdir(join(root, "entry.arkr"));
    assert.equal((await automaticProjectForImport(input, root)).path, join(root, "entry-2.arkr"));
  } finally { await rm(root, { recursive: true, force: true }); }
});
