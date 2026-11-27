import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DiagnosticService, HeadlessProjectSession, LightweightProjectPreparationService, ProjectService, recoveryGapReport } from "../src/index.js";
import { assertSourceResult } from "@arkreverse/protocol";

// Package tests run with cwd=packages/application; direct node --test may run at workspace root.
const rootPath = resolve(fileURLToPath(new URL("../../../../", import.meta.url)));
const input = join(rootPath, "artifacts/fixtures/p1/basic-control-flow.abc");
const native = join(rootPath, "build/dev/native/arkr-raw-inspect");

test("quality, view cache and streaming export remain consistent after reopen", async context => {
  try { await access(input); await access(native); } catch { context.skip("Pinned fixture/native worker unavailable"); return; }
  const temporary = await mkdtemp(join(tmpdir(), "arkreverse-m1-")); const projectPath = join(temporary, "fixture.arkr");
  const project = await ProjectService.create(projectPath);
  try { await new LightweightProjectPreparationService(project).prepare({ inputPath: input, workerPath: native }); }
  finally { await project.close(); }
  let session = await HeadlessProjectSession.open(projectPath, { workerPath: native });
  try {
    const before = await session.sourceCoverage(); assert.equal(before.counts.generated, 0);
    assert.equal(before.counts["not-generated"] + before.counts["no-body"], before.totalFunctions);
    const unit = session.sourceUnits()[0]!;
    const quality = new DiagnosticService(session.project);
    const finish = quality.begin(unit, "state-contract-test");
    const generating = await quality.coverage([{ unit, scope: "state-contract-test" }]);
    assert.equal(generating.counts.generating + generating.counts["no-body"], unit.functionCount);
    finish(); assert.equal((await quality.coverage([{ unit, scope: "state-contract-test" }])).counts.generating, 0);
    await quality.recordFailure(unit, "state-contract-test", new Error("controlled reader failure"));
    const failed = await quality.query([{ unit, scope: "state-contract-test" }]);
    assert.ok(failed.items.length > 0); assert.equal(failed.items[0]!.category, "execution");
    const readable = await session.getSource({ sourceUnitKey: unit.sourceUnitKey }); assertSourceResult(readable.view);
    const low = await session.getSource({ sourceUnitKey: unit.sourceUnitKey, mode: "low-level-js" }); assertSourceResult(low.view);
    assert.notEqual(readable.view.sourceId, low.view.sourceId);
    assert.match(readable.result.text, /ArkReverse 可读源码视图/);
    assert.match(low.result.text, /ArkReverse 按需反编译/);
    const after = await session.sourceCoverage(); assert.ok(after.counts["not-generated"] < before.counts["not-generated"]);
    const abort = new AbortController(); abort.abort(new Error("controlled cancellation"));
    await assert.rejects(session.getSource({ sourceUnitKey: unit.sourceUnitKey, signal: abort.signal }), /controlled cancellation/);
    assert.deepEqual(await session.sourceCoverage(), after);
    const diagnostics = await session.diagnostics();
    assert.equal(diagnostics.items.length, readable.view.diagnostics.length);
    const report = recoveryGapReport([readable.view, readable.view], session.sourceUnits().length);
    assert.equal(report.coverage.uniqueFunctions, readable.view.functions.length);
    const destination = join(temporary, "export"); await session.exportSources({ destination, concurrency: 2 });
    const manifest = JSON.parse(await readFile(join(destination, "manifest.json"), "utf8"));
    const record = manifest.files.find((value: { sourceUnitKey: string }) => value.sourceUnitKey === unit.sourceUnitKey);
    assert.equal(await readFile(join(destination, record.sourcePath), "utf8"), readable.result.text);
    assert.equal(record.sourceId, readable.view.sourceId);
    const exported = await session.sourceCoverage(); assert.equal(exported.counts["not-generated"], 0);
    await session.close(); session = await HeadlessProjectSession.open(projectPath, { workerPath: native });
    assert.deepEqual(await session.sourceCoverage(), exported);
    assert.equal((await session.getSource({ sourceUnitKey: unit.sourceUnitKey })).view.sourceId, readable.view.sourceId);
  } finally { await session.close(); await rm(temporary, { recursive: true, force: true }); }
});

test("search and xref cursors preserve filters, all 120 sites and snapshot identity", async context => {
  try { await access(input); await access(native); } catch { context.skip("Pinned fixture/native worker unavailable"); return; }
  const temporary = await mkdtemp(join(tmpdir(), "arkreverse-m1-pages-"));
  const project = await ProjectService.create(join(temporary, "fixture.arkr")); const index = await project.openIndex();
  try {
    await new LightweightProjectPreparationService(project).prepare({ inputPath: input, workerPath: native });
    const session = await HeadlessProjectSession.attach(project, index, { workerPath: native });
    const baselineKey = session.summary.baselines[0]!;
    const firstId = Math.max(...index.baselineEntities(baselineKey).map(value => value.localId)) + 1;
    index.upsertBaselineEntities(Array.from({ length: 8 }, (_, n) => ({ baselineKey, localId: firstId+n,
      entityKey: `test:page:${n}`, kind: "function" as const, rawEntityId: null, parentId: null,
      displayName: `m1-page-${n}`, sourcePath: "page.js", flags: 0 })));
    index.upsertBaselineUsages([{ baselineKey, sourceId: firstId+1, targetId: firstId, targetText: "", relation: "call",
      certainty: "exact", sites: Array.from({ length: 120 }, (_, pc) => ({ pc, operandIndex: 0 })) },
    { baselineKey, sourceId: firstId+2, targetId: firstId, targetText: "", relation: "read", certainty: "candidate",
      sites: [{ pc: 900, operandIndex: 0 }] }]);
    let cursor: string | undefined; const seen: number[] = [];
    do {
      const page = session.referencePage("test:page:0", { direction: "incoming", relation: "call", certainty: "exact", limit: 23,
        ...(cursor === undefined ? {} : { cursor }) });
      assert.equal(page.truncated, false); assert.ok(page.returnedSites <= 23);
      seen.push(...page.items.flatMap(value => value.sites.map(site => site.pc))); cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    assert.deepEqual(seen, Array.from({ length: 120 }, (_, i) => i));
    assert.deepEqual(session.referenceCounts("test:page:0"), { incoming: 121, outgoing: 0 });
    const first = session.referencePage("test:page:0", { direction: "incoming", limit: 1 }); assert.ok(first.nextCursor);
    assert.throws(() => session.referencePage("test:page:0", { cursor: first.nextCursor!, relation: "read" }), /INVALID_CURSOR/);
    index.upsertBaselineUsages([{ baselineKey, sourceId: firstId+3, targetId: firstId, targetText: "", relation: "call",
      certainty: "exact", sites: [{ pc: 800, operandIndex: 0 }] }]);
    assert.throws(() => session.referencePage("test:page:0", { direction: "incoming", cursor: first.nextCursor! }), /STALE_CURSOR/);
    cursor = undefined; const keys: string[] = [];
    do {
      const page = session.searchPage("m1-page-", { limit: 3, ...(cursor === undefined ? {} : { cursor }) });
      keys.push(...page.items.map(value => value.entityKey)); cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    assert.equal(new Set(keys).size, 8); assert.equal(keys.length, 8);
  } finally { index.close(); await project.close(); await rm(temporary, { recursive: true, force: true }); }
});

test('call graphs filter before limits, exclude definitions, count both-direction sites once and keep all endpoints', async context => {
  try { await access(input); await access(native); } catch { context.skip('Pinned fixture/native worker unavailable'); return; }
  const temporary = await mkdtemp(join(tmpdir(), 'arkreverse-call-graph-'));
  const project = await ProjectService.create(join(temporary, 'fixture.arkr'));
  const index = await project.openIndex();
  try {
    await new LightweightProjectPreparationService(project).prepare({ inputPath: input, workerPath: native });
    const session = await HeadlessProjectSession.attach(project, index, { workerPath: native });
    const baselineKey = session.summary.baselines[0]!;
    const first = Math.max(...index.baselineEntities(baselineKey).map(value => value.localId)) + 1;
    index.upsertBaselineEntities(Array.from({ length: 605 }, (_, i) => ({ baselineKey, localId: first+i,
      entityKey: `graph:${i}`, kind: i < 4 ? 'function' as const : 'string' as const, rawEntityId: null,
      parentId: null, displayName: `graph-${i}`, sourcePath: 'fixture.ts', flags: 0 })));
    index.upsertBaselineUsages([
      ...Array.from({ length: 601 }, (_, i) => ({ baselineKey, sourceId: first, targetId: first+4+i,
        targetText: '', relation: 'string' as const, certainty: 'exact' as const, sites: [{ pc:i, operandIndex:0 }] })),
      ...Array.from({ length: 601 }, (_, i) => ({ baselineKey, sourceId: first, targetId: 0,
        targetText: `unresolved:${i}`, relation: 'call' as const, certainty: 'unresolved' as const, sites: [{ pc:i, operandIndex:-1 }] })),
      { baselineKey, sourceId:first, targetId:first+1, targetText:'', relation:'call', certainty:'candidate', sites:[{pc:1,operandIndex:0}] },
      { baselineKey, sourceId:first, targetId:first+2, targetText:'', relation:'call', certainty:'exact', sites:[{pc:2,operandIndex:0},{pc:3,operandIndex:0}] },
      { baselineKey, sourceId:first, targetId:first+3, targetText:'', relation:'function', certainty:'exact', sites:[{pc:4,operandIndex:0}] },
      { baselineKey, sourceId:first, targetId:0, targetText:'unknown callee', relation:'call', certainty:'unresolved', sites:[{pc:5,operandIndex:-1}] },
    ]);
    const graph = session.callGraph('graph:0', { direction:'both', depth:2 });
    assert.equal(graph.edges.find(edge => edge.targetKey === 'graph:2')?.sites, 2);
    assert.ok(!graph.edges.some(edge => edge.relation === 'function'));
    const limited = session.callGraph('graph:0', { certainty:'exact', maxNodes:2 });
    assert.deepEqual(limited.nodes.map(node => node.entityKey), ['graph:0','graph:2']);
    const nodes = new Set(limited.nodes.map(node => node.entityKey));
    assert.ok(limited.edges.every(edge => nodes.has(edge.sourceKey) && nodes.has(edge.targetKey)));
    const references = session.referencePage('graph:0', { direction:'outgoing', relation:'call' });
    assert.ok(references.items.some(item => item.targetKey === null && item.certainty === 'unresolved'));
    const unit = session.sourceUnits()[0]!;
    assert.equal((await session.navigation.locate(unit.sourceUnitKey))[0]!.range?.start, 0);
  } finally { index.close(); await project.close(); await rm(temporary, { recursive:true,force:true }); }
});
