import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { McpAdapterError, ProjectRootAuthorizer } from "../src/index.js";

test("project root authorization accepts contained projects and enforces permission", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "arkreverse-mcp-auth-"));
  try {
    const allowed = join(fixture, "allowed");
    const project = join(allowed, "wallet.arkr");
    await mkdir(project, { recursive: true });
    const authorizer = await ProjectRootAuthorizer.create({
      allowedRoots: [allowed],
      permission: "analysis-write",
    });
    const result = await authorizer.authorizeExistingProject(project, "analysis-write");
    assert.equal(result.realPath, await realpath(project));
    assert.equal(result.allowedRoot, await realpath(allowed));
    assert.throws(() => authorizer.assertPermission("manage"), (error: unknown) =>
      error instanceof McpAdapterError && error.code === "PERMISSION_DENIED");
    const input = join(allowed, "entry.hap"); await writeFile(input, "fixture");
    assert.equal((await authorizer.authorizeExistingFile(input, "analysis-write")).realPath, await realpath(input));
    const androidApk = join(allowed, "sample.apk"); await writeFile(androidApk, "fixture");
    await assert.rejects(authorizer.authorizeExistingFile(androidApk, "analysis-write"), (error: unknown) =>
      error instanceof McpAdapterError
      && error.code === "INVALID_ARGUMENT"
      && /HarmonyOS.*NOT Android/i.test(error.message)
      && error.details?.reasonCode === "UNSUPPORTED_PLATFORM");
    const destination = join(allowed, "new.arkr");
    assert.equal((await authorizer.authorizeCreatableProject(destination)).realPath,
      join(await realpath(allowed), "new.arkr"));
    await mkdir(destination);
    await assert.rejects(authorizer.authorizeCreatableProject(destination), (error: unknown) =>
      error instanceof McpAdapterError && error.code === "CONFLICT");
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("project root authorization rejects sibling and symlink escapes", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "arkreverse-mcp-escape-"));
  try {
    const allowed = join(fixture, "allowed");
    const outside = join(fixture, "outside");
    const escapedLink = join(allowed, "escaped.arkr");
    await mkdir(allowed, { recursive: true });
    await mkdir(outside, { recursive: true });
    const authorizer = await ProjectRootAuthorizer.create({ allowedRoots: [allowed] });
    await assert.rejects(authorizer.authorizeExistingProject(outside), (error: unknown) =>
      error instanceof McpAdapterError && error.code === "PERMISSION_DENIED");
    try {
      await symlink(outside, escapedLink, process.platform === "win32" ? "junction" : undefined);
    } catch (error) {
      if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") return;
      throw error;
    }
    await assert.rejects(authorizer.authorizeExistingProject(escapedLink), (error: unknown) =>
      error instanceof McpAdapterError && error.code === "PERMISSION_DENIED");
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("explicit local paths allow only supported projects and analysis inputs", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "arkreverse-mcp-local-"));
  try {
    const project = join(fixture, "example.arkr");
    const input = join(fixture, "entry.hap");
    const unrelated = join(fixture, "data.txt");
    const androidDex = join(fixture, "classes.dex");
    const iosIpa = join(fixture, "sample.ipa");
    await mkdir(project);
    await writeFile(input, "fixture");
    await writeFile(unrelated, "fixture");
    await writeFile(androidDex, "fixture");
    await writeFile(iosIpa, "fixture");
    const authorizer = await ProjectRootAuthorizer.create({
      allowedRoots: [], permission: "analysis-write", explicitLocalPaths: true,
    });
    assert.deepEqual(authorizer.allowedRoots, []);
    assert.equal((await authorizer.authorizeExistingProject(project)).realPath, await realpath(project));
    assert.equal((await authorizer.authorizeExistingFile(input, "analysis-write")).realPath, await realpath(input));
    await assert.rejects(authorizer.authorizeExistingProject(fixture), { code: "INVALID_ARGUMENT" });
    await assert.rejects(authorizer.authorizeExistingFile(unrelated, "analysis-write"), { code: "INVALID_ARGUMENT" });
    await assert.rejects(authorizer.authorizeExistingFile(androidDex, "analysis-write"), /NOT Android/i);
    await assert.rejects(authorizer.authorizeExistingFile(iosIpa, "analysis-write"), /NOT Android.*iOS/i);
    await assert.rejects(authorizer.authorizeCreatableProject(join(fixture, "new")), { code: "INVALID_ARGUMENT" });
    try {
      await symlink(join(fixture, "missing"), join(fixture, "linked.arkr"));
      await assert.rejects(authorizer.authorizeCreatableProject(join(fixture, "linked.arkr")), { code: "CONFLICT" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    }
    await assert.rejects(ProjectRootAuthorizer.create({
      allowedRoots: [], permission: "manage", explicitLocalPaths: true,
    }), { code: "INVALID_ARGUMENT" });
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});
