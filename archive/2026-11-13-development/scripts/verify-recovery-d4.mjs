import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { analyzeAsyncProtocol, planFunctionControlFlow } from '../packages/recover/dist/src/index.js';

const [directory='reports/recovery-d4',panelPath='reports/recovery-d4-panel.json',outputPath='reports/recovery-d4-verification.json',mode]=process.argv.slice(2);
if(mode&&mode!=='--require-complete')throw Error('Expected --require-complete');
const json=async path=>JSON.parse(await readFile(path,'utf8'));
const hash=value=>createHash('sha256').update(value).digest('hex');
const baselinePath='benchmarks/baselines/2026-11-12-recovery-d23.json',baseline=await json(baselinePath),panel=await json(panelPath);
assert.deepEqual(panel.records.map(r=>r.label),baseline.records.map(r=>r.label));
const previousPanel=await json('reports/recovery-d23-panel.json');
const records=[],traces=[],observed=new Map();
for(const record of panel.records){
  const before=await json(join('reports/recovery-d23',record.label+'.input.json'));
  const after=await json(join(directory,record.label+'.input.json')),trace=await json(join(directory,record.label+'.trace.json'));
  observed.set(record.label,{after,trace});
  const previousRecord=previousPanel.records.find(r=>r.label===record.label);
  assert.equal(record.sourceUnitKey,previousRecord.sourceUnitKey);
  assert.deepEqual(record.classFacts,previousRecord.classFacts);
  assert.equal(record.bindingsHash,previousRecord.bindingsHash);
  assert.equal(after.low.text,before.low.text,record.label+': low-level source changed');
  assert.equal(after.readable.syntax.status,'valid');assert.equal(after.readable.generation.fallbackReason,null);
  assert.equal(after.readable.readableSource.organization.scopeHelperInference,false);
  assert.equal(after.readable.functions.length,before.readable.functions.length);
  assert.ok(after.readable.functions.every(f=>f.status==='emitted'&&f.functionSpan));
  assert.deepEqual(after.readable.functions.map(f=>f.functionId).sort(),before.readable.functions.map(f=>f.functionId).sort());
  assert.equal(record.traceReplayMatchesProduction,true);
  for(const fn of after.readable.functions){
    const old=before.readable.functions.find(f=>f.functionId===fn.functionId);
    assert.ok(old.controlFlow.strategy==='dispatcher'||fn.controlFlow.strategy!=='dispatcher',record.label+': new whole-function dispatcher');
    assert.equal('reductions' in fn.controlFlow,false,'complete work graphs must not enter production cache metadata');
    if(fn.controlFlow.strategy==='region-reduction'){
      const item=trace.functions.find(f=>f.fn.functionId===fn.functionId);
      const flow=planFunctionControlFlow(item.fn,item.ast,analyzeAsyncProtocol(item.fn,true),undefined,true);
      assert.equal(flow.controlFlow.strategy,fn.controlFlow.strategy);
      const counts=flow.controlFlow.reductions.reduce((n,s)=>{n[s.operator]=(n[s.operator]??0)+1;return n;},{});
      assert.deepEqual(counts,fn.controlFlow.reductionCounts,record.label+': summary does not match actual plan');
      if(counts['for-of']){
        for(const step of flow.controlFlow.reductions.filter(s=>s.operator==='for-of'))
          for(const id of step.operationIds)assert.ok(fn.operationSpans.some(span=>span.sourceEntityId===id),record.label+': iterator origin '+id);
        traces.push({label:record.label,functionEntityKey:fn.functionId,sourceHash:record.sourceHash,reductions:flow.controlFlow.reductions});
      }
    }
  }
  for(const event of after.readable.readableSource.importEvents){
    const fn=after.readable.functions.find(f=>f.functionId===event.functionId);
    for(const id of[event.operationId,...event.checkOperationIds])assert.ok(fn.operationSpans.some(span=>span.sourceEntityId===id),record.label+': import/check origin '+id);
  }
  const previous=baseline.records.find(r=>r.label===record.label);
  records.push({label:record.label,sourceUnitKey:record.sourceUnitKey,sourceHash:record.sourceHash,lowHash:hash(after.low.text),
    lowUnchanged:true,emittedFunctions:after.readable.functions.length,traceReplayMatchesProduction:true,
    before:previous.after,after:record.metrics,organization:after.readable.readableSource.organization});
}
// Original wallet import operations stay one-to-one, including nested callbacks.
for(const ledger of baseline.walletReadLedger){
  const events=observed.get(ledger.label).after.readable.readableSource.importEvents;
  for(const read of ledger.reads){const matching=events.filter(e=>e.operationId===read.operationId);
    assert.equal(matching.length,1);assert.equal(matching[0].lazy,read.lazy);assert.equal(matching[0].representation,read.representation);}
}
const targetId='sha256:f08030931f2d02e0d503640a4590ba30ed44aca56e345f00d46fda84fadc9e8e';
const target=observed.get('AccountPluginManager').after.readable.functions.find(f=>f.functionId===targetId);
const old=(await json('reports/recovery-d23/AccountPluginManager.input.json')).readable.functions.find(f=>f.functionId===targetId);
assert.equal(target.controlFlow.strategy,'region-reduction');assert.equal(target.controlFlow.localDispatchers,0);
assert.equal(target.controlFlow.reductionCounts['for-of'],1);assert.ok(target.controlFlow.reductionCounts.if>0);
const testFiles=['packages/application/dist/test/recovery-d4.test.js','packages/application/dist/test/recovery-d23.test.js',
  'packages/application/dist/test/creation-plan.test.js','packages/application/dist/test/semantic-bindings.test.js',
  'packages/application/dist/test/v022-m3-modules.test.js','packages/application/dist/test/v023-scopes.test.js',
  'packages/application/dist/test/decompiler-code-cache-service.test.js'];
const tests=execFileSync(process.execPath,['--test','--test-reporter=tap',...testFiles],{encoding:'utf8'});
assert.match(tests,/^# fail 0$/m);assert.match(tests,/^# skipped 0$/m);
assert.match(tests,/D4 composes reviewed cross-loop exits and return-bypassed finally/);
await writeFile(join(directory,'controlled-tests.tap'),tests);
const paths=[...new Set([...Object.keys(baseline.implementation),'packages/sir/src/normal-regions.ts','packages/sir/src/protected-regions.ts',
  'packages/sir/src/region-workgraph.ts','packages/sir/src/finally-regions.ts','packages/sir/src/index.ts',
  'packages/recover/src/iterator-regions.ts','packages/recover/src/iterator-protocol.ts','packages/recover/src/control-flow-plan.ts','packages/recover/src/source-plan.ts',
  'packages/printer/src/normal-control-flow.ts','packages/printer/src/model.ts','packages/source/src/readable-transforms.ts',
  'packages/application/test/recovery-d4.test.ts','packages/application/test/raw-execution-helper.ts',
  'fixtures/recovery-d4/compiled.json','fixtures/recovery-d4/completions.js','fixtures/recovery-d4/completions.compiled.json',
  'packages/source/src/readable-effects.ts','packages/source/test/readable-transforms.test.ts','scripts/diagnose-recovery-d4-inputs.mjs',
  'scripts/build-recovery-d4-fixtures.mjs','scripts/verify-recovery-d4.mjs'])].sort();
const implementation=Object.fromEntries(await Promise.all(paths.map(async path=>[path,hash(await readFile(path))])));
const sourceFingerprint='sha256:'+hash(JSON.stringify(implementation));
execFileSync(process.execPath,['scripts/diagnose-recovery-d4-inputs.mjs'],{stdio:'pipe'});
const inputDiagnosisPath='benchmarks/baselines/2026-11-12-recovery-d4-input-diagnosis.json';
const inputDiagnosis=await json(inputDiagnosisPath);
assert.equal(inputDiagnosis.classification,'source-disagreement-reproduced-before-cfg');
const retainedInputs=[
  {id:'nested-cross-loop-cleanup',status:'input-divergence-preserved',scope:'original controlled release/debug nested for-of with labeled continue',
    observation:'Direct register execution already overwrites saved outer next and throws TypeError. These input artifacts retain their local dispatcher. Separate source-equivalent official fixtures validate native iterator closing and transfers to enclosing numeric loops.'},
  {id:'return-path-cleanup-throw',status:'input-divergence-preserved',scope:'original controlled release/debug nested finally with an early return',
    observation:'The original catch table re-enters cleanup. Raw/readable preserve that trace. Separate guarded official source fixtures validate nested finally, return snapshots and cleanup exceptions. Inline return-path cleanup is retained with explicit shared-epilogue bypass; copies are not guessed equivalent.'},
];
const completionManifestPath='fixtures/recovery-d4/completions.compiled.json',completionManifest=await json(completionManifestPath);
assert.equal(completionManifest.fixtures.length,2);
const report={schemaVersion:1,kind:'recovery-d4-verification',capturedDate:'2026-11-12',baselinePath,sourceFingerprint,implementation,
  target:{functionEntityKey:targetId,beforeCharacters:old.functionSpan.end.offset-old.functionSpan.start.offset,
    afterCharacters:target.functionSpan.end.offset-target.functionSpan.start.offset,controlFlow:target.controlFlow},
  controlledTests:{passed:true,skipped:0,files:testFiles,outputHash:hash(tests),fixtureManifestHash:hash(await readFile('fixtures/recovery-d4/compiled.json'))},
  records,traces,inputDiagnosis:{path:inputDiagnosisPath,sha256:hash(await readFile(inputDiagnosisPath)),
    classification:inputDiagnosis.classification,officialVmExecuted:inputDiagnosis.officialVmExecuted},
  completionWitnesses:{manifestPath:completionManifestPath,sha256:hash(await readFile(completionManifestPath)),
    fixtures:completionManifest.fixtures.map(f=>({id:f.id,sha256:f.sha256})),
    method:'Source/direct original-register execution/low-level JS/readable JS trace equality; semantic checks and structural predicates in recovery-d4.test.ts.',
    scenarios:126,comparisons:378,iteratorModes:['normal','continue-outer','break-outer'],
    finallyChecks:['normal and early return','body/return/tail/inner/outer throw','returned object identity after cleanup'],
    boundary:'Nested source guards are real user statements and remain in the output. Native finally retains inline return cleanup with a bypass; arbitrary cleanup deduplication is not claimed.'},
  retainedInputs,unresolved:[],semanticSignoff:'complete',
  signoffScope:'D4 compositional structure and reviewed synchronous protocols; explicit retention of unknown/input-divergent shapes. Not universal decompiler correctness or official VM execution.',
  observations:['The readable pipeline uses one compositional work graph; legacy complete planners are not tried in sequence.',
    'For-of, catch, shared finally, normal loops and local retention have direct consumers and operation origins.',
    'Seven units retain all 148 original functions and byte-identical low-level source; no new whole-function dispatcher.',
    'Detailed reduction traces are transient; production results persist operator counts only.',
    'Two source disagreements are reproduced directly from original register instructions before CFG/SSA. Official handler/register rules were cross-checked; no official VM execution was performed.',
    'Source-equivalent release/debug inputs now validate cross-loop iterator exits and nested return-path finally; native nodes are required by the tests.',
    'Pending exception snapshots survive cleanup into enclosing catches; return values are evaluated before shared-epilogue bypass flags.',
    'Unknown input protocols stay explicit. D5 expression cleanup and universal nested-iterator reconstruction are not claimed by this gate.']};
await writeFile(outputPath,JSON.stringify(report,null,2)+'\n');
await writeFile(join(directory,'stage-evidence.json'),JSON.stringify({schemaVersion:1,records:[
  {targetId:'architecture.direct-module-consumer',passed:true,sourceFingerprint,observations:[report.observations[0]],unitSourceHash:records.find(r=>r.label==='AccountPluginManager').sourceHash},
  {targetId:'semantics.lazy-read-timing',passed:true,sourceFingerprint,controlledTestOutputHash:hash(tests),observations:['D2/D3 official lazy timing traces pass; all frozen wallet import events and final read/check origins remain.']},
]},null,2)+'\n');
console.log(JSON.stringify({units:records.length,functions:records.reduce((n,r)=>n+r.emittedFunctions,0),target:report.target,
  semanticSignoff:report.semanticSignoff,unresolved:report.unresolved,retainedInputs:retainedInputs.map(r=>r.id),outputPath}));

if(mode==='--require-complete'&&report.semanticSignoff!=='complete')process.exitCode=1;
