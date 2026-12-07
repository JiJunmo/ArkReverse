import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { IndexService } from "@arkreverse/index";
import { createSourceUnitKey } from "@arkreverse/protocol";
import type { SourceUnitClass, SourceUnitFunction } from "@arkreverse/source";
import {
  HeadlessProjectSession,
  LightweightProjectPreparationService,
  ProjectImportService,
  ProjectService,
  linkWorkspacePackages,
  type WorkspaceLinkArtifactInput,
} from "../src/index.js";

const workspace = fileURLToPath(new URL("../../../../", import.meta.url));
const fixtureEntry = resolve(workspace, "artifacts/fixtures/p1/basic-control-flow.abc");
const fixtureCommon = resolve(workspace, "artifacts/fixtures/p1/try-catch.abc");
const fixtureConflict = resolve(workspace, "artifacts/fixtures/p1/literal-arrays.abc");
const worker = resolve(workspace, "build/dev/native/arkr-raw-inspect");

function makeFn(entityKey: string, name: string, memberKind: SourceUnitFunction["memberKind"] = "top-level"): SourceUnitFunction {
  return {
    entityKey,
    originalEntityId: entityKey,
    originalRecordEntityId: "rec:1",
    originalName: name,
    displayName: name,
    qualifiedName: name,
    memberKind,
    sourceLine: null,
    hasBody: false,
    instructionCount: 0,
    totalCodeBytes: "0",
  };
}

function makeClass(
  artifactId: `sha256:${string}`,
  name: string,
  ctorKey: string,
  baseClass: SourceUnitClass["baseClass"] = null,
): SourceUnitClass {
  return {
    classUnitKey: createSourceUnitKey({ artifactId, kind: "class", originalLocator: `class:${name}` }),
    displayName: name,
    constructor: makeFn(ctorKey, name, "constructor"),
    methods: [],
    confidence: "exact",
    baseClass,
  };
}

test("ProjectImportService allows explicit multi-package append only when allowAppend is set", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-multi-import-"));
  const fileA = join(root, "a.abc");
  const fileB = join(root, "b.abc");
  await writeFile(fileA, Buffer.from("abc-payload-a"));
  await writeFile(fileB, Buffer.from("abc-payload-b"));
  const project = await ProjectService.create(join(root, "multi.arkr"), { name: "multi" });
  try {
    const importer = new ProjectImportService(project);
    await project.importFile(fileA, { mediaKind: "application/vnd.ark.abc" });

    await assert.rejects(
      importer.assertInput(fileB),
      /不同|新项目/,
    );
    const allowed = await importer.assertInput(fileB, undefined, { allowAppend: true });
    assert.equal(allowed.decision, "append");
    const same = await importer.assertInput(fileA, undefined, { allowAppend: true });
    assert.equal(same.decision, "same-input");
  } finally {
    await project.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("linkWorkspacePackages links cross-package imports, re-exports, and extends into SCHEMA_V10 workspace_links", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-workspace-link-"));
  const index = await IndexService.open(join(root, "index.sqlite"), { projectId: "link-test" });
  try {
    const hapArtifactId = `sha256:${"1".repeat(64)}` as const;
    const hspArtifactId = `sha256:${"2".repeat(64)}` as const;
    const hapBaselineKey = `baseline:v1:sha256:${"a".repeat(64)}` as const;
    const hspBaselineKey = `baseline:v1:sha256:${"b".repeat(64)}` as const;

    const hapUnitKey = createSourceUnitKey({ artifactId: hapArtifactId, kind: "module", originalLocator: "entry/Main" });
    const hspUtilUnitKey = createSourceUnitKey({ artifactId: hspArtifactId, kind: "module", originalLocator: "common/Util" });
    const hspIndexUnitKey = createSourceUnitKey({ artifactId: hspArtifactId, kind: "module", originalLocator: "common/Index" });

    const utilFnKey = `raw:v1:fn:${"c".repeat(32)}`;
    const baseCtorKey = `raw:v1:fn:${"d".repeat(32)}`;
    const derivedCtorKey = `raw:v1:fn:${"e".repeat(32)}`;

    const artifacts: WorkspaceLinkArtifactInput[] = [
      {
        abcPath: join(root, "entry.abc"),
        abcArtifactId: hapArtifactId,
        baselineKey: hapBaselineKey,
        packageInfo: { bundleName: "com.demo.app", moduleName: "entry" },
        catalog: {
          schemaVersion: 1,
          kind: "source-unit-catalog",
          catalogId: `sha256:${"1".repeat(64)}`,
          status: "complete",
          artifactId: hapArtifactId,
          rawSnapshotId: `sha256:${"1".repeat(64)}`,
          recoveryContextId: null,
          enumerationComplete: true,
          counts: { rawRecords: 1, sourceUnits: 1, classes: 1, functions: 1, assignedFunctions: 1 },
          units: [{
            sourceUnitKey: hapUnitKey,
            unitKind: "module",
            logicalPath: "entry/src/main/ets/Main.ts",
            pathEvidence: "module",
            originalRecordEntityIds: [],
            moduleName: "&entry/src/main/ets/Main&",
            moduleDeclarations: [],
            imports: [
              {
                kind: "regular",
                recordIndex: 0,
                moduleRequest: "@normalized:N&common&&common/Index&",
                importedName: "formatToken",
                localName: "formatToken",
                resolvedModuleName: null,
              },
              {
                kind: "regular",
                recordIndex: 1,
                moduleRequest: "@normalized:N&common&&common/src/main/ets/Util&",
                importedName: "BaseService",
                localName: "BaseService",
                resolvedModuleName: null,
              },
            ],
            exports: [],
            classes: [makeClass(hapArtifactId, "DerivedService", derivedCtorKey, {
              importSlot: 1,
              kind: "named",
              displayName: "BaseService",
              targetClassUnitKey: null,
              targetConstructorKey: null,
              certainty: "unresolved",
              evidenceOperationId: null,
            })],
            functions: [],
            internalFunctions: [],
            functionCount: 1,
          }],
        },
      },
      {
        abcPath: join(root, "common.abc"),
        abcArtifactId: hspArtifactId,
        baselineKey: hspBaselineKey,
        packageInfo: { bundleName: "com.demo.app", moduleName: "common" },
        catalog: {
          schemaVersion: 1,
          kind: "source-unit-catalog",
          catalogId: `sha256:${"2".repeat(64)}`,
          status: "complete",
          artifactId: hspArtifactId,
          rawSnapshotId: `sha256:${"2".repeat(64)}`,
          recoveryContextId: null,
          enumerationComplete: true,
          counts: { rawRecords: 2, sourceUnits: 2, classes: 1, functions: 2, assignedFunctions: 2 },
          units: [
            {
              sourceUnitKey: hspIndexUnitKey,
              unitKind: "module",
              logicalPath: "common/Index.ts",
              pathEvidence: "module",
              originalRecordEntityIds: [],
              moduleName: "&common/Index&",
              moduleDeclarations: [],
              imports: [],
              exports: [{
                kind: "indirect",
                exportedName: "formatToken",
                localName: null,
                importedName: "formatToken",
                moduleRequest: "@normalized:N&&&common/src/main/ets/Util&",
                resolvedModuleName: "&common/src/main/ets/Util&",
              }],
              classes: [],
              functions: [],
              internalFunctions: [],
              functionCount: 0,
            },
            {
              sourceUnitKey: hspUtilUnitKey,
              unitKind: "module",
              logicalPath: "common/src/main/ets/Util.ts",
              pathEvidence: "module",
              originalRecordEntityIds: [],
              moduleName: "&common/src/main/ets/Util&",
              moduleDeclarations: [
                { slot: 0, rawFunctionEntityKey: utilFnKey },
                { slot: 1, rawFunctionEntityKey: baseCtorKey },
              ],
              imports: [],
              exports: [
                { kind: "local", exportedName: "formatToken", localName: "formatToken", localCellIndex: 0, moduleRequest: null, resolvedModuleName: null },
                { kind: "local", exportedName: "BaseService", localName: "BaseService", localCellIndex: 1, moduleRequest: null, resolvedModuleName: null },
              ],
              classes: [makeClass(hspArtifactId, "BaseService", baseCtorKey)],
              functions: [makeFn(utilFnKey, "formatToken")],
              internalFunctions: [],
              functionCount: 2,
            },
          ],
        },
      },
    ];

    const packageContextHash = `sha256:${"f".repeat(64)}` as const;
    const result = await linkWorkspacePackages(index, { packageContextHash, artifacts });
    assert.ok(result.edgeCount >= 3, `expected at least 3 cross-package edges, got ${result.edgeCount}`);

    const incomingToFn = index.workspaceLinks(result.revision.linkRevision, utilFnKey, "incoming", 50);
    assert.ok(
      incomingToFn.some(edge => edge.sourceKey === hapUnitKey && edge.relation === "import" && edge.certainty === "exact"),
      "cross-package barrel re-export import must resolve directly to HSP function",
    );

    const baseClassKey = createSourceUnitKey({ artifactId: hspArtifactId, kind: "class", originalLocator: "class:BaseService" });
    const derivedClassKey = createSourceUnitKey({ artifactId: hapArtifactId, kind: "class", originalLocator: "class:DerivedService" });
    const incomingToBase = index.workspaceLinks(result.revision.linkRevision, baseClassKey, "incoming", 50);
    assert.ok(
      incomingToBase.some(edge => edge.sourceKey === derivedClassKey && edge.relation === "extends" && edge.certainty === "exact"),
      "cross-package class extends must link derived HAP class to HSP base class",
    );

    // Second invocation with identical inputs must hit cache without recomputation.
    const cached = await linkWorkspacePackages(index, { packageContextHash, artifacts });
    assert.equal(cached.revision.linkRevision, result.revision.linkRevision);
    assert.equal(cached.edgeCount, result.edgeCount);
  } finally {
    index.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("LightweightProjectPreparationService supports multi-package append, dependency tracking, conflict rejection, and removal", async (context) => {
  try { await Promise.all([access(fixtureEntry), access(fixtureCommon), access(fixtureConflict), access(worker)]); }
  catch { context.skip("native fixtures or raw worker unavailable"); return; }

  const root = await mkdtemp(join(tmpdir(), "arkreverse-multi-pkg-e2e-"));
  try {
    const entryHap = join(root, "entry.hap");
    const commonHsp = join(root, "common.hsp");
    const conflictHsp = join(root, "common-v2.hsp");
    await writeStoreZip(entryHap, [
      {
        name: "module.json",
        data: Buffer.from(JSON.stringify({
          app: { bundleName: "com.demo.multi" },
          module: {
            name: "entry",
            type: "entry",
            dependencies: [{ moduleName: "common" }, { moduleName: "analytics" }],
          },
        })),
      },
      { name: "ets/modules.abc", data: await readFile(fixtureEntry) },
    ]);
    await writeStoreZip(commonHsp, [
      {
        name: "module.json",
        data: Buffer.from(JSON.stringify({
          app: { bundleName: "com.demo.multi" },
          module: { name: "common", type: "shared" },
        })),
      },
      { name: "ets/modules.abc", data: await readFile(fixtureCommon) },
    ]);
    await writeStoreZip(conflictHsp, [
      {
        name: "module.json",
        data: Buffer.from(JSON.stringify({
          app: { bundleName: "com.demo.multi" },
          module: { name: "common", type: "shared" },
        })),
      },
      { name: "ets/modules.abc", data: await readFile(fixtureConflict) },
    ]);

    const projectPath = join(root, "workspace.arkr");
    const project = await ProjectService.create(projectPath, { name: "workspace" });
    try {
      const prep = new LightweightProjectPreparationService(project);
      // 1. Prepare single HAP first.
      const first = await prep.prepare({ inputPath: entryHap, workerPath: worker, buildIndex: true });
      assert.equal(first.context.artifacts.length, 1);
      assert.equal(first.artifacts.length, 1);
      const entryBaselineKey = first.context.artifacts[0]!.cacheIdentity.baselineKey;
      assert.ok(entryBaselineKey);

      // 2. Append common.hsp explicitly.
      const second = await prep.prepare({
        inputPath: commonHsp,
        inputPaths: [commonHsp],
        append: true,
        workerPath: worker,
        buildIndex: true,
      });
      assert.equal(second.context.artifacts.length, 2, "workspace context should contain both HAP and HSP");
      assert.equal(second.artifacts.length, 1, "incremental append should only index newly added HSP");
      assert.equal(
        second.context.artifacts.find(item => item.abcArtifactId === first.artifacts[0]!.abcArtifactId)?.cacheIdentity.baselineKey,
        entryBaselineKey,
        "existing HAP baselineKey must remain unchanged after appending HSP",
      );

      // 3. Reject conflicting module (same bundleName + moduleName, different ABC).
      await assert.rejects(
        prep.prepare({
          inputPath: conflictHsp,
          inputPaths: [conflictHsp],
          append: true,
          workerPath: worker,
          buildIndex: true,
        }),
        /PACKAGE_CONFLICT/,
      );
    } finally {
      await project.close();
    }

    // 4. Reopen via HeadlessProjectSession and verify managed multi-package opens writable & tracks dependencies.
    const session = await HeadlessProjectSession.open(projectPath, { workerPath: worker });
    let commonRootId: `sha256:${string}`;
    try {
      assert.equal(session.project.readOnly, false, "managed multi-package .arkr must reopen writable");
      const pkgs = session.packages();
      assert.equal(pkgs.length, 2);
      const entryPkg = pkgs.find(item => item.moduleName === "entry")!;
      const commonPkg = pkgs.find(item => item.moduleName === "common")!;
      assert.ok(entryPkg && commonPkg);
      assert.equal(entryPkg.missingDependencies.some(d => d.moduleName === "common"), false);
      assert.equal(entryPkg.missingDependencies.some(d => d.moduleName === "analytics"), true);
      commonRootId = commonPkg.id as `sha256:${string}`;
    } finally {
      await session.close();
    }

    // 5. Remove common.hsp and verify clean relink.
    const reopen = await ProjectService.openForAnalysis(projectPath);
    try {
      const prep = new LightweightProjectPreparationService(reopen);
      const removed = await prep.removePackage({ rootArtifactId: commonRootId, workerPath: worker });
      assert.equal(removed.artifacts.length, 1);
    } finally {
      await reopen.close();
    }

    const afterRemove = await HeadlessProjectSession.open(projectPath, { workerPath: worker });
    try {
      const pkgs = afterRemove.packages();
      assert.equal(pkgs.length, 1);
      assert.equal(pkgs[0]!.missingDependencies.some(d => d.moduleName === "common"), true);
    } finally {
      await afterRemove.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/** Minimal store-only ZIP writer for deterministic test HAP/HSP archives. */
async function writeStoreZip(targetPath: string, entries: readonly { name: string; data: Buffer }[]): Promise<void> {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const crc = crc32(entry.data);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8); // store
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(entry.data.length, 18);
    localHeader.writeUInt32LE(entry.data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuf, entry.data);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(entry.data.length, 20);
    centralHeader.writeUInt32LE(entry.data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + entry.data.length;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  await writeFile(targetPath, Buffer.concat([...localParts, ...centralParts, eocd]));
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i]!;
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}
