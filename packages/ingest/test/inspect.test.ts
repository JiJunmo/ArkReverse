import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { inspectPackage, readArtifact } from "../src/index.js";
import { createZip } from "./zip-fixture.js";

test("inspects a HAP and reports modules and relevant artifacts", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-ingest-"));
  try {
    const hap = join(root, "demo.hap");
    await writeFile(hap, createZip([
      { name: "module.json", content: JSON.stringify({ module: { name: "entry", type: "entry" } }) },
      { name: "ets/modules.abc", content: Buffer.from([1, 2, 3, 4]), deflate: true },
      { name: "libs/arm64-v8a/libdemo.so", content: "native" },
      { name: "resources/base/media/icon.png", content: "png" },
      { name: "META-INF/SIGNATURE.SF", content: "signature" },
    ]));
    const session = await inspectPackage(hap);
    assert.equal(session.schemaVersion, 1);
    assert.equal(session.package.kind, "hap");
    assert.equal(session.package.entryCount, 5);
    assert.equal(session.package.modules[0]?.name, "entry");
    assert.equal(session.package.modules[0]?.type, "entry");
    assert.deepEqual(
      session.package.artifacts.map((artifact) => artifact.kind),
      ["configuration", "abc", "native-library", "resource", "signature"],
    );
    assert.match(session.package.sha256 ?? "", /^[0-9a-f]{64}$/);
    assert.equal(session.package.diagnostics.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("uses an explicit package kind for extensionless content-addressed objects", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-ingest-object-"));
  try {
    const objectPath = join(root, "9f0d4a");
    await writeFile(objectPath, createZip([
      { name: "ets/modules.abc", content: Buffer.from("abc") },
    ]));
    const session = await inspectPackage(objectPath, { packageKind: "hap" });
    assert.equal(session.package.kind, "hap");
    assert.equal(session.package.artifacts[0]?.path, "ets/modules.abc");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("recursively inventories HAP files inside an APP", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-app-"));
  try {
    const nested = createZip([
      { name: "module.json", content: JSON.stringify({ module: { name: "feature" } }) },
      { name: "modules.abc", content: "abc" },
    ]);
    const app = join(root, "bundle.app");
    await writeFile(app, createZip([{ name: "feature.hap", content: nested, deflate: true }]));
    const session = await inspectPackage(app);
    assert.equal(session.package.kind, "app");
    assert.equal(session.package.entryCount, 3);
    assert.equal(session.package.modules[0]?.name, "feature");
    assert.ok(session.package.artifacts.some((artifact) => artifact.path === "feature.hap!/modules.abc"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reports bytecode encryption only in the HAP with a recognized marker", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-protected-package-"));
  try {
    const makeHap = (metadata: Buffer) => createZip([
      { name: "ets/modules.abc", content: "abc" },
      { name: "encrypt/metadata.info", content: metadata },
    ]);
    const app = join(root, "bundle.app");
    await writeFile(app, createZip([
      { name: "protected.hap", content: makeHap(Buffer.from("HCIF\x01\x00\x00\x00")) },
      { name: "plain.hap", content: makeHap(Buffer.from("textfile")) },
    ]));
    const { package: inventory } = await inspectPackage(app);
    assert.deepEqual(inventory.diagnostics.map(({ code, path }) => ({ code, path })), [
      { code: "ARCHIVE_PROTECTED_BYTECODE", path: "protected.hap!/encrypt/metadata.info" },
    ]);
    const abcs = inventory.artifacts.filter(item => item.kind === "abc");
    assert.equal(abcs.length, 2);
    assert.equal(abcs[0]?.sha256, undefined);
    assert.equal((await readArtifact(app, abcs[1]!)).toString(), "abc");
    assert.match(abcs[1]?.sha256 ?? "", /^[0-9a-f]{64}$/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("inspects directories without following symbolic links", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-directory-"));
  try {
    await mkdir(join(root, "ets"));
    await writeFile(join(root, "ets/modules.abc"), "abc");
    if (!(await trySymlink(process.platform === "win32" ? root : "/etc/passwd", join(root, "outside")))) {
      context.skip("当前 Windows 环境禁止创建符号链接或目录联接");
      return;
    }
    const session = await inspectPackage(root);
    assert.equal(session.package.kind, "directory");
    assert.equal(session.package.entryCount, 1);
    assert.equal(session.package.diagnostics[0]?.code, "DIRECTORY_SYMLINK_REJECTED");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects a symbolic link supplied as the input root", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-root-link-"));
  try {
    const target = join(root, "target");
    await mkdir(target);
    const link = join(root, "input");
    if (!(await trySymlink(target, link))) {
      context.skip("当前 Windows 环境禁止创建符号链接或目录联接");
      return;
    }
    await assert.rejects(inspectPackage(link), /must not be a symbolic link/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reports malformed module configuration without discarding the package inventory", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-config-"));
  try {
    const hap = join(root, "bad-config.hap");
    await writeFile(hap, createZip([
      { name: "module.json", content: "{" },
      { name: "modules.abc", content: "abc" },
    ]));
    const session = await inspectPackage(hap);
    assert.equal(session.package.artifacts.length, 2);
    assert.equal(session.package.diagnostics[0]?.code, "CONFIG_PARSE_FAILED");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reads top-level and nested ABC artifacts by their structured container chain", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-read-artifact-"));
  try {
    const nested = createZip([{ name: "ets/feature.abc", content: "nested-abc", deflate: true }]);
    const app = join(root, "bundle.app");
    await writeFile(app, createZip([
      { name: "ets/root.abc", content: "root-abc" },
      { name: "feature.hap", content: nested, deflate: true },
    ]));
    const session = await inspectPackage(app);
    const rootArtifact = session.package.artifacts.find((artifact) => artifact.path === "ets/root.abc");
    const nestedArtifact = session.package.artifacts.find(
      (artifact) => artifact.path === "feature.hap!/ets/feature.abc",
    );
    assert.ok(rootArtifact);
    assert.ok(nestedArtifact);
    assert.equal((await readArtifact(app, rootArtifact)).toString(), "root-abc");
    assert.equal((await readArtifact(app, nestedArtifact)).toString(), "nested-abc");
    assert.deepEqual(nestedArtifact.containerChain, ["feature.hap"]);
    assert.equal(nestedArtifact.entryPath, "ets/feature.abc");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects changed directory artifacts and symbolic links during artifact reads", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-read-directory-"));
  try {
    await mkdir(join(root, "ets"));
    const abc = join(root, "ets/modules.abc");
    await writeFile(abc, "original");
    const session = await inspectPackage(root);
    const artifact = session.package.artifacts.find((candidate) => candidate.kind === "abc");
    assert.ok(artifact);
    await writeFile(abc, "changed");
    await assert.rejects(readArtifact(root, artifact), /hash changed/);

    await rm(abc);
    if (await trySymlink(process.platform === "win32" ? root : "/etc/passwd", abc)) {
      await assert.rejects(readArtifact(root, artifact), /symbolic link/);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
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
