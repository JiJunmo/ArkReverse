import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { IndexService } from "../src/index-service.js";
import { INDEX_SCHEMA_VERSION } from "../src/model.js";

test("IndexService SCHEMA_V10 stores, queries, and replaces cross-package workspace_links cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "arkr-ws-links-"));
  const dbPath = join(dir, "index.sqlite");
  const index = await IndexService.open(dbPath, { projectId: "proj-multi" });
  try {
    assert.equal(INDEX_SCHEMA_VERSION, 10);
    index.resetBaseline({
      baselineKey: "base:hap",
      artifactId: "sha256:" + "1".repeat(64),
      catalogId: "cat:hap",
      state: "complete",
      structureComplete: true,
      enumerationComplete: true,
      expectedFunctions: 1,
      indexedFunctions: 1,
      checkpointOrdinal: 1,
    });
    index.upsertBaselineEntities([{
      baselineKey: "base:hap",
      localId: 1,
      entityKey: "fn:hap:init",
      kind: "function",
      rawEntityId: "m1",
      parentId: null,
      displayName: "init",
      sourcePath: "entry/src/main/ets/Main.ts",
      flags: 0,
    }]);

    index.resetBaseline({
      baselineKey: "base:hsp",
      artifactId: "sha256:" + "2".repeat(64),
      catalogId: "cat:hsp",
      state: "complete",
      structureComplete: true,
      enumerationComplete: true,
      expectedFunctions: 1,
      indexedFunctions: 1,
      checkpointOrdinal: 1,
    });
    index.upsertBaselineEntities([{
      baselineKey: "base:hsp",
      localId: 1,
      entityKey: "fn:hsp:log",
      kind: "function",
      rawEntityId: "m2",
      parentId: null,
      displayName: "LogUtil.info",
      sourcePath: "common/src/main/ets/utils/LogUtil.ts",
      flags: 0,
    }]);

    const rev = index.replaceWorkspaceLinks(
      {
        linkRevision: "link:rev1",
        packageContextHash: "sha256:" + "a".repeat(64),
        linkPolicyVersion: 1,
        sourceBaselines: ["base:hap", "base:hsp"],
      },
      [{
        sourceBaselineKey: "base:hap",
        sourceEntityKey: "fn:hap:init",
        targetBaselineKey: "base:hsp",
        targetEntityKey: "fn:hsp:log",
        targetText: "LogUtil.info",
        relation: "call",
        certainty: "exact",
        sites: [12, 40, 12],
      }],
    );

    assert.equal(rev.edgeCount, 1);
    const loadedRev = index.workspaceLinkRevision("sha256:" + "a".repeat(64));
    assert.equal(loadedRev?.linkRevision, "link:rev1");

    const outgoing = index.workspaceLinks("link:rev1", "fn:hap:init", "outgoing", 20);
    assert.equal(outgoing.length, 1);
    assert.equal(outgoing[0]?.targetKey, "fn:hsp:log");
    assert.equal(outgoing[0]?.targetName, "LogUtil.info");
    assert.deepEqual(outgoing[0]?.sites.map(s => s.pc), [12, 40]);

    const incoming = index.workspaceLinks("link:rev1", "fn:hsp:log", "incoming", 20);
    assert.equal(incoming.length, 1);
    assert.equal(incoming[0]?.sourceKey, "fn:hap:init");
    assert.equal(incoming[0]?.sourceName, "init");

    assert.deepEqual(index.workspaceLinkCounts("link:rev1", "fn:hsp:log"), { incoming: 2, outgoing: 0 });
    assert.equal(index.workspaceLinkSiteCount("link:rev1", "fn:hap:init", "outgoing", { relation: "call" }), 2);

    // Replacing links for same context replaces previous revision atomically
    index.replaceWorkspaceLinks(
      {
        linkRevision: "link:rev2",
        packageContextHash: "sha256:" + "a".repeat(64),
        linkPolicyVersion: 1,
        sourceBaselines: ["base:hap", "base:hsp"],
      },
      [],
    );
    assert.equal(index.workspaceLinks("link:rev1", "fn:hap:init", "outgoing").length, 0);
    assert.equal(index.workspaceLinkRevision("sha256:" + "a".repeat(64))?.linkRevision, "link:rev2");
  } finally {
    index.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
