import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
const hash=x=>createHash('sha256').update(x).digest('hex'),json=async p=>JSON.parse(await readFile(p,'utf8'));
const directory='reports/recovery-d6',output='benchmarks/baselines/2026-11-13-recovery-d7.json';
const d6Path='benchmarks/baselines/2026-11-13-recovery-d6.json',d6=await json(d6Path);
assert.equal(d6.semanticSignoff,'complete');
for(const[path,digest]of Object.entries(d6.implementation))assert.equal(hash(await readFile(path)),digest,'Stale D6 source evidence: '+path);
const desktopPath='reports/recovery-d7-desktop.json',desktop=await json(desktopPath);
assert.equal(desktop.ok,true);assert.equal(desktop.coldCacheRemoved,true);assert.equal(desktop.gracefulExit,true);
assert.deepEqual(desktop.consoleErrors,[]);assert.equal(desktop.crossEntryTextEqual.length,5);
for(const expected of['F12 definition','Shift+F12 references','F2 Unicode rename','UI export and integrity verification','sibling project save'])assert.ok(desktop.checks.includes(expected));
const mcpPath='reports/recovery-d7-mcp.json',mcp=await json(mcpPath);
for(const key of['cwdOutsideRepository','stdoutProtocolOnly','stdioHttpTextEqual','stdioWithoutRoot','legacyRootCompatible','httpRejectsOutsideProject'])assert.equal(mcp[key],true,key);
assert.equal(mcp.generatedFunctions,mcp.totalFunctions);assert.deepEqual(mcp.transports,['stdio','streamable-http']);
const unitsPath='reports/recovery-d7-packaged-units.json',units=await json(unitsPath);assert.equal(units.ok,true);
assert.equal(units.records.length,7);assert.equal(units.records.reduce((n,r)=>n+r.functions,0),148);
for(const item of units.records){const original=d6.modules.find(r=>r.label===item.label);assert.equal(item.sourceSha256,original.sourceHash);assert.equal(item.lowSha256,original.lowHash);assert.equal(item.lowOperationCoverageIdentical,true);}
for(const file of units.integrity)assert.equal(hash(await readFile(file.path)),file.sha256,'Stale bundled JS evidence: '+file.path);
const oldPath='reports/recovery-d7-followup.tap',old=await readFile(oldPath,'utf8');assert.match(old,/^# fail 0$/m);assert.match(old,/^# skipped 0$/m);
assert.ok(old.includes('D7 old project refreshes member facts'));assert.ok(old.includes('M2/M3 official release/debug ABC'));
const testsPath='reports/recovery-d7-workspace-tests.log',tests=await readFile(testsPath,'utf8');
const sum=kind=>[...tests.matchAll(new RegExp('ℹ '+kind+' (\\d+)','g'))].reduce((n,r)=>n+Number(r[1]),0);
const testCounts={total:sum('tests'),passed:sum('pass'),failed:sum('fail'),skipped:sum('skipped')};
assert.equal(testCounts.total,451);assert.equal(testCounts.passed,448);assert.equal(testCounts.failed,0);assert.equal(testCounts.skipped,3);
assert.equal((tests.match(/ test: Done/g)??[]).length,16);assert.doesNotMatch(tests,/test: Failed/);
const manifestPath='packages/desktop/out/recovery-d67/releases/ArkReverse-0.3.1-recovery-d67-macos-arm64.json',release=await json(manifestPath);
assert.equal(release.buildLabel,'recovery-d67');assert.equal(release.zipIntegrity,'verified');assert.equal(release.extractedSignature,'verified');
assert.equal(release.extractedMcpSelfCheck.ok,true);assert.equal(release.sourceDirty,true);
assert.equal(hash(await readFile(join('packages/desktop/out/recovery-d67/releases',release.archive))),release.sha256);
const paths=[...Object.keys(d6.implementation),'packages/application/test/recovery-d7.test.ts','packages/abckit/test/profiles.test.ts',
 'packages/workbench/test/readable-source.test.ts','scripts/validate-packaged-desktop.mjs','scripts/validate-packaged-mcp.mjs',
 'scripts/verify-recovery-d7-packaged-units.mjs','scripts/verify-recovery-d7.mjs','scripts/package-release-macos.mjs'];
const implementation=Object.fromEntries(await Promise.all([...new Set(paths)].sort().map(async p=>[p,hash(await readFile(p))])));
const sourceFingerprint='sha256:'+hash(JSON.stringify(implementation));
const evidence=async path=>({path,sha256:hash(await readFile(path))});
const report={schemaVersion:1,kind:'recovery-d7-verification',semanticSignoff:'complete',version:'0.3.1',buildLabel:'recovery-d67',sourceFingerprint,implementation,
 d6:await evidence(d6Path),tests:{...testCounts,record:await evidence(testsPath),skips:'Two corpus compiler/recompile cases and one CLI compiler case require the full OpenHarmony toolchain; separate official SDK es2abc release/debug witnesses passed.'},
 desktop:{record:await evidence(desktopPath),checks:desktop.checks,coldCacheRemoved:true,textEqual:desktop.crossEntryTextEqual,sourceSha256:desktop.sourceSha256},
 mcp:{record:await evidence(mcpPath),transports:mcp.transports,stdioWithoutRoot:true,stdioHttpTextEqual:true},
 packagedUnits:{record:await evidence(unitsPath),units:7,functions:148,verifiedRuntimeFiles:units.sourceIntegrityFiles,coldWarmDiskIdentical:true,lowOperationCoverageIdentical:true},
 oldProject:{record:await evidence(oldPath),checks:['typed member fact refresh','stale readable key rejection','getter entity definition and PC location','durable Unicode comment and rename','disk reopen with unavailable native backend','no new analysis run'],
 scope:'Available persisted member facts refresh catalog presentation in memory; immutable artifacts/annotations are not rewritten. Missing legacy facts remain unproven; target body reconstruction retains its existing local fallback.'},
 release:{record:await evidence(manifestPath),...release},
 limits:['Same development Mac; independent-device install and native file picker require manual verification.',
 'No full wallet/browser reanalysis; selected real units and one small HAP.', 'No new version/tag/commit/push; dirty snapshot is explicitly recorded.',
 'Not a claim of universal source recovery, complete dynamic environments or new platform support.']};
await writeFile(output,JSON.stringify(report,null,2)+'\n');
const evidencePath=join(directory,'stage-evidence.json'),stages=await json(evidencePath);
stages.records=stages.records.filter(r=>r.targetId!=='delivery.packaged-cold');
stages.records.push({targetId:'delivery.packaged-cold',passed:true,sourceFingerprint,reportPath:output,observations:[
 'Final bundle: seven units / 148 functions cold/warm/disk text and low-level operation coverage match source.',
 'Small HAP GUI/HTTP/CLI/packaged stdio/export agree after cache removal; MCP HTTP/stdin share the source contract.',
 'Old project getter/PC/rename/comments persist; 448 tests pass and three full-toolchain cases explicitly skip.',
 'ZIP integrity, extracted ad-hoc signature and MCP self-check verified; no release tag or remote push.']});
await writeFile(evidencePath,JSON.stringify(stages,null,2)+'\n');
console.log(JSON.stringify({output,tests:testCounts,zip:release.archive,sha256:release.sha256}));
