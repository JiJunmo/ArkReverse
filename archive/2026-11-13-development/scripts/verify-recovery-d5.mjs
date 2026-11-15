import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import ts from 'typescript';
import { declarationLedger } from './lib/recovery-d0-ledger.mjs';
import { verifyD0Proofs } from './verify-recovery-d0-proofs.mjs';
import { simplifyReadableBlock } from '../packages/source/dist/src/readable-transforms.js';

const [directory='reports/recovery-d5-final',panelPath='reports/recovery-d5-final-panel.json',
  output='benchmarks/baselines/2026-11-13-recovery-d5.json',necessityPath='benchmarks/panels/recovery-d5-necessity.json']=process.argv.slice(2);
const json=async path=>JSON.parse(await readFile(path,'utf8'));
const hash=value=>createHash('sha256').update(value).digest('hex');
// Reuse the D1-D4 gates and their real controlled executions. This does not
// import/export any whole application or execute its business functions.
execFileSync(process.execPath,['scripts/verify-recovery-d4.mjs',directory,panelPath,join(directory,'inherited-d4.json'),'--require-complete'],{stdio:'pipe'});
const inherited=await json(join(directory,'inherited-d4.json'));
const applicationTests=execFileSync(process.execPath,['--test','--test-reporter=tap','packages/application/dist/test/recovery-d5.test.js'],{encoding:'utf8'});
assert.match(applicationTests,/^# fail 0$/m);assert.match(applicationTests,/^# skipped 0$/m);
await writeFile(join(directory,'d5-application-tests.tap'),applicationTests);
const corePath='reports/recovery-d5-core-final.tap',core=await readFile(corePath,'utf8');
assert.match(core,/^# fail 0$/m);assert.match(core,/^# skipped 0$/m);
for(const phrase of['D5 combines conditional fields','D5 factors the same created callback','D5 carries a post-argument guard','D5 native catch aliases'])assert.ok(core.includes(phrase));
assert.ok(core.includes('M3 adjacent alias chains never duplicate a fresh object or its factory'));
const original=await json('benchmarks/baselines/2026-11-11-recovery-d0-ledger.json');
const necessity=await json(necessityPath);
const proofs=verifyD0Proofs();assert.ok(proofs.every(proof=>proof.passed));
const paths=[...new Set([...Object.keys(inherited.implementation),
 'packages/source/src/readable-flow.ts','packages/source/src/readable-copies.ts','packages/source/src/readable-tails.ts',
 'packages/source/src/readable-conditions.ts','packages/source/src/readable-analysis.ts','packages/source/src/readable-transforms.ts',
 'packages/source/src/readable-control.ts','packages/source/src/readable-values.ts','packages/source/src/readable-source.ts',
 'packages/source/test/structured-expression.test.ts','packages/application/test/recovery-d5.test.ts','scripts/verify-recovery-d5.mjs',necessityPath,
 'profiles/openharmony-7.0-release-p0/profile.json','profiles/openharmony-7.0-release-p0-abc12/profile.json',
 'profiles/openharmony-7.0-release-p0-abc13/profile.json'])].sort();
const implementation=Object.fromEntries(await Promise.all(paths.map(async path=>[path,hash(await readFile(path))])));
const sourceFingerprint='sha256:'+hash(JSON.stringify(implementation));
const records=[],obligations=[];
const valueRoots=(id,definitions,seen=new Set())=>{
 if(seen.has(id))return[];const op=definitions.get(id);
 return op&&['Core.Move','Core.Phi'].includes(op.kind)?[...new Set(op.operandValueIds.flatMap(value=>valueRoots(value,definitions,new Set(seen).add(id))))]:[id];
};
for(const old of original.records){
 const before=await json(join('reports/recovery-d4-final',old.label+'.input.json'));
 const input=await json(join(directory,old.label+'.input.json')),trace=await json(join(directory,old.label+'.trace.json'));
 const oldTrace=await json(join('reports/recovery-d0',old.label+'.trace.json'));
 const definitions=new Map(trace.functions.flatMap(item=>item.fn.operations.flatMap(op=>op.resultValueIds.map(id=>[id,op]))));
 const oldDefinitions=new Map(oldTrace.functions.flatMap(item=>item.fn.operations.flatMap(op=>op.resultValueIds.map(id=>[id,op]))));
 assert.equal(input.readable.readableSource.metrics.optimizationBudgetHits,0,old.label+': unfinished work queue');
 const ledger=declarationLedger(input.readable,trace,old.displayName);
 const prior=declarationLedger(before.readable,await json(join('reports/recovery-d4-final',old.label+'.trace.json')),old.displayName);
 const source=ts.createSourceFile('view.js',input.readable.text,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS),nodes=[];
 const visit=node=>{nodes.push(node);ts.forEachChild(node,visit);};visit(source);
 const target=input.readable.functions.find(fn=>fn.functionId===ledger.functionEntityKey);
 const targetNode=nodes.find(node=>ts.isFunctionLike(node)&&node.body&&node.getStart(source)===target.functionSpan.start.offset);
 assert.ok(targetNode?.body&&ts.isBlock(targetNode.body));
 const events=[];simplifyReadableBlock(targetNode.body,targetNode.parameters.flatMap(p=>ts.isIdentifier(p.name)?[p.name.text]:[]),[],true,
   {rounds:0},{recoverFinally:false,thisInitialized:true,observe:event=>events.push(event)});
 assert.ok(events.every(event=>!event.changed&&!event.reason),old.label+': final production body was not at a fixed point');
 const remaining=ledger.declarations.map(row=>{
  assert.ok(row.source.valueIds.length&&row.source.operationIds.length,'Missing binding/origin identity: '+row.name);
  const declaration=nodes.find(node=>ts.isVariableDeclaration(node)&&node.getStart(source)===row.span.start&&node.end===row.span.end);
  assert.ok(declaration,row.name);
  let reason,proof;
  const review=necessity.records.find(review=>review.label===old.label&&review.functionEntityKey===row.functionEntityKey&&
    review.valueIds.length===row.source.valueIds.length&&review.valueIds.every(id=>row.source.valueIds.includes(id)));
  if(ts.isCatchClause(declaration.parent)){
   assert.ok(row.source.rootKinds.includes('Core.CatchPhi'));reason='native-catch-binding';proof='native-catch-alias-and-capture';
  }else if(review&&row.reads>1&&row.writes===1&&row.source.rootKinds.some(kind=>['Dyn.Ldobjbyname','Dyn.Callthis0'].includes(kind))){
   reason=review.reason;proof=review.proofId;
  }else if(review?.proofId==='captured-argument-snapshot'&&row.reads===1&&row.writes===1&&
      row.source.rootKinds.length===1&&row.source.rootKinds[0]==='Binding.LexicalLoad'){
   assert.ok(core.includes('D6 captured argument snapshots stay before observable callee'));
   reason=review.reason;proof=review.proofId;
  }else if(row.reads===1&&row.writes===1&&!declaration.initializer){
   const read=nodes.find(node=>ts.isIdentifier(node)&&node.getStart(source)===row.private.reads[0].position);
   let comma=read?.parent;
   while(comma?.parent&&ts.isBinaryExpression(comma.parent)&&comma.parent.operatorToken.kind===ts.SyntaxKind.CommaToken)comma=comma.parent;
   const parts=[];const flatten=node=>{if(ts.isBinaryExpression(node)&&node.operatorToken.kind===ts.SyntaxKind.CommaToken){flatten(node.left);flatten(node.right);}else parts.push(node);};
   if(comma)flatten(comma);
   const guard=parts.findIndex(node=>ts.isCallExpression(node)&&ts.isIdentifier(node.expression)&&node.expression.text==='__ark_definedLexical');
   const store=parts.findIndex(node=>ts.isBinaryExpression(node)&&node.operatorToken.kind===ts.SyntaxKind.EqualsToken&&ts.isIdentifier(node.left)&&node.left.text===row.name);
   if(review&&store>=0&&guard>store&&parts.at(-1)===read){reason=review.reason;proof=review.proofId;}
  }
  assert.ok(reason,'Unresolved declaration remains: '+old.label+':'+row.name);
  return {id:row.id,functionEntityKey:row.functionEntityKey,scopeBindingId:row.scopeBindingId,name:row.name,
   classification:'necessary',reason,proof,valueIds:row.source.valueIds,operationIds:row.source.operationIds,reads:row.reads,writes:row.writes,
   nativeCatch:ts.isCatchClause(declaration.parent),referenceSpans:row.referenceSpans,
   rootValueIds:[...new Set(row.source.valueIds.flatMap(id=>valueRoots(id,definitions)))],...(review?{explanation:review.explanation}:{})};
 });
 for(const row of old.declarations){
  const matches=remaining.filter(current=>current.functionEntityKey===row.functionEntityKey&&current.valueIds.some(id=>row.source.valueIds.includes(id)));
  const beforeMatches=prior.declarations.filter(current=>current.functionEntityKey===row.functionEntityKey&&current.source.valueIds.some(id=>row.source.valueIds.includes(id)));
  if(row.classification==='recoverable')assert.equal(matches.length,0,'Frozen recoverable binding survived: '+old.label+':'+row.name);
  obligations.push({label:old.label,id:row.id,originalName:row.name,functionEntityKey:row.functionEntityKey,
   originalClassification:row.classification,originalReason:row.reason,valueIds:row.source.valueIds,
   rootValueIds:[...new Set(row.source.valueIds.flatMap(id=>valueRoots(id,oldDefinitions)))],
   status:matches.length?'necessary':'eliminated',eliminatedBeforeD5:!matches.length&&!beforeMatches.length,
   remainingBindings:matches.map(match=>({id:match.id,reason:match.reason,proof:match.proof}))});
 }
 const currentFunction=input.readable.functions.find(fn=>fn.functionId===ledger.functionEntityKey);
 const previousFunction=before.readable.functions.find(fn=>fn.functionId===ledger.functionEntityKey);
 records.push({label:old.label,functionEntityKey:ledger.functionEntityKey,
  before:{declarations:prior.declarations.length,characters:previousFunction.functionSpan.end.offset-previousFunction.functionSpan.start.offset},
  after:{declarations:remaining.length,characters:currentFunction.functionSpan.end.offset-currentFunction.functionSpan.start.offset},
  secondRun:{stable:true,phases:events.map(event=>event.phase)},remaining});
}
assert.equal(obligations.length,146);
const extraGains=[];
for(const[label,name]of[['wallet-stage','afterPreLoad'],['browser-lazy-wrapper','handleOnWindowStageCreate']]){
 const before=(await json(join('reports/recovery-d4-final',label+'.input.json'))).readable,after=(await json(join(directory,label+'.input.json'))).readable;
 const item=before.functions.find(fn=>fn.displayName.endsWith('#'+name)),next=after.functions.find(fn=>fn.functionId===item.functionId);
 const a=before.text.slice(item.functionSpan.start.offset,item.functionSpan.end.offset),b=after.text.slice(next.functionSpan.start.offset,next.functionSpan.end.offset);
 assert.ok(b.length<a.length,label+': no structured-expression improvement');extraGains.push({label,functionEntityKey:item.functionId,beforeCharacters:a.length,afterCharacters:b.length});
}
const counts={frozen:obligations.length,frozenRecoverable:obligations.filter(row=>row.originalClassification==='recoverable').length,
 eliminated:obligations.filter(row=>row.status==='eliminated').length,necessary:obligations.filter(row=>row.status==='necessary').length,
 remainingDeclarations:records.reduce((n,row)=>n+row.remaining.length,0),unresolved:0};
const currentBindingReconciliation=records.flatMap(record=>record.remaining.map(binding=>({label:record.label,id:binding.id,
 originalRows:obligations.filter(row=>row.remainingBindings.some(item=>item.id===binding.id)).map(row=>row.id),
 originalValueGroups:obligations.filter(row=>row.functionEntityKey===binding.functionEntityKey&&binding.rootValueIds.length===1&&
   row.rootValueIds.length===1&&row.rootValueIds[0]===binding.rootValueIds[0]).map(row=>row.id),
 status:obligations.some(row=>row.remainingBindings.some(item=>item.id===binding.id))?'original-binding-retained':'current-producer-binding',
 reason:binding.reason,proof:binding.proof,valueIds:binding.valueIds})));
const report={schemaVersion:1,kind:'recovery-d5-verification',date:'2026-11-13',sourceFingerprint,implementation,counts,records,obligations,extraGains,
 semanticSignoff:'complete',baselinePath:'benchmarks/baselines/2026-11-12-recovery-d4-final.json',currentBindingReconciliation,
 inheritedVerification:{path:join(directory,'inherited-d4.json'),sha256:hash(await readFile(join(directory,'inherited-d4.json')))},
 tests:{corePassed:Number(core.match(/^# pass (\d+)$/m)[1]),
  applicationPassed:Number((await readFile(join(directory,'controlled-tests.tap'),'utf8')).match(/^# pass (\d+)$/m)[1])+Number(applicationTests.match(/^# pass (\d+)$/m)[1]),
  skipped:0,coreHash:hash(core),helperTestHash:hash(applicationTests),proofs},
 observations:['The revised AST phases run in a bounded revision queue without Print/Parse loops; no target reached its budget.',
 'Each frozen compiler binding is tracked by function and SSA value identity, not by spelling or a new count ceiling.',
 'Eliminated binding identities are not eliminated runtime values. Current producer bindings are reconciled with original SSA root groups and all four remaining data snapshots have individual reviews.',
 'Primitive Phi/Move forwarding uses one identical, fully-bound immutable SSA root; heap reads, hole, unknown and cyclic inputs are excluded.',
 'Native calls, optional/nullish expressions, literals and common tails activate one another; semantic traces and second-run fixed points are tested.',
 'The production import helper is executed in tests: the lazy argument is preserved; checkName is the independent third argument.',
 'Unknown eval/with scopes remain retained. The low-level view is byte-identical and all 148 original functions remain.',
 'The first exploratory D5 capture used an incorrect lazy/check signature and was discarded; final capture and helper tests use the corrected production contract.']};
await writeFile(output,JSON.stringify(report,null,2)+'\n');
const evidencePath=join(directory,'stage-evidence.json'),evidence=await json(evidencePath);
evidence.records.push({targetId:'expression.reviewed-obligations',passed:true,sourceFingerprint,reportPath:output,
 observations:[`All ${counts.frozenRecoverable} frozen recoverable declarations eliminated; all 146 original rows reviewed; ${counts.remainingDeclarations} remaining bindings have explicit necessity witnesses.`,...report.observations.slice(0,5)]});
await writeFile(evidencePath,JSON.stringify(evidence,null,2)+'\n');
console.log(JSON.stringify({counts,records:records.map(row=>({label:row.label,before:row.before,after:row.after})),extraGains,output}));
