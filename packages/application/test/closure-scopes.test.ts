import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {access,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {runInNewContext} from 'node:vm';
import test from 'node:test';
import {HeadlessProjectSession,ProjectService,LightweightProjectPreparationService} from '../src/index.js';
import {sourceScript} from './source-script-helper.js';

test('official release/debug ABC preserve scoped callbacks, unregister identity and protected boundaries',async t=>{
 const workspace=fileURLToPath(new URL('../../../../',import.meta.url)),workerPath=join(workspace,'build/dev/native/arkr-raw-inspect');
 try{await access(workerPath)}catch{t.skip('Native worker unavailable; pinned fixtures need no compiler');return}
 const manifest=JSON.parse(await readFile(join(workspace,'fixtures/v023-scopes/compiled.json'),'utf8'));
 const source=await readFile(join(workspace,manifest.source),'utf8'),sha=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
 assert.equal(sha(source),manifest.sourceSha256);
 const original=runInNewContext(source.replace(/^export \{.*\};$/gm,'').replace(/^export default.*;$/gm,'').replace(/^export /gm,'')+'\n({a12,moduleTag,ordinaryTry})');
 const temporary=await mkdtemp(join(tmpdir(),'arkreverse-v023-scopes-'));
 try{for(const fixture of manifest.fixtures){
  const bytes=Buffer.from(fixture.base64,'base64');assert.equal(sha(bytes),fixture.sha256);
  const input=join(temporary,fixture.id+'.abc'),path=join(temporary,fixture.id+'.arkr');await writeFile(input,bytes);
  const project=await ProjectService.create(path);try{await new LightweightProjectPreparationService(project).prepare({inputPath:input,workerPath})}finally{await project.close()}
  const session=await HeadlessProjectSession.open(path,{readOnly:true,workerPath});
  try{
   const unit=session.sourceUnits()[0]!;
   const raw=await session.getSource({sourceUnitKey:unit.sourceUnitKey,mode:'low-level-js'}),readable=await session.getSource({sourceUnitKey:unit.sourceUnitKey});
   assert.equal(readable.view.syntax,'valid');assert.equal(readable.view.coverage.counts.generated,unit.functionCount);
   assert.equal(readable.result.generation?.engine,'semantic-bindings-v1');
   assert.equal(readable.result.readableSource?.metrics.inputParses,0);
   const nested=readable.view.functions.filter(fn=>fn.scope?.placement==='nested');assert.equal(nested.length,6);
   for(const child of nested){const owner=readable.view.functions.find(fn=>fn.entityKey===child.scope!.parentEntityKey)!;
    assert.ok(child.bodyRange!.start>owner.bodyRange!.start&&child.bodyRange!.end<owner.bodyRange!.end);
    assert.ok(readable.view.symbols.some(symbol=>symbol.role==='definition'&&symbol.target.resolution==='exact'&&symbol.target.entityKey===child.entityKey));
   }
   assert.deepEqual(readable.view.classNames?.[0]?.publicNames,['PublicClass']);assert.equal(readable.view.classNames?.[0]?.originalName,'a12');
   const region=readable.view.functions.find(fn=>fn.displayName==='ordinaryTry')!.bodyRange!;
   const regionText=readable.view.text.slice(region.start,region.end);assert.equal((regionText.match(/catch \(/g)??[]).length,1);assert.doesNotMatch(regionText,/__ark_dispatchState/);
   const api=runInNewContext(raw.view.text+'\n'+sourceScript(readable.view.text)+'\nfunc_main_0();({a12,moduleTag,ordinaryTry})',{__ark_env:null},{timeout:1000});
   for(const candidate of [api,original]){
    const first=new candidate.a12('first'),second=new candidate.a12('second'),[callback,read]=first.make(4),[other]=second.make(20),[again]=first.make(30);
    assert.notEqual(callback,other);assert.notEqual(callback,again);
    assert.deepEqual(Array.from(callback(2)),['first',7]);assert.equal(read(),7);assert.deepEqual(Array.from(other(3)),['second',24]);assert.deepEqual(Array.from(again(4)),['first',35]);
    assert.deepEqual(Array.from(callback(1)),['first',8]);
    let listener:((delta:number)=>number)|undefined;const bus={on(fn:(delta:number)=>number){assert.equal(listener,undefined);listener=fn},off(fn:(delta:number)=>number){assert.equal(fn,listener);listener=undefined;return 'removed'}};
    const remove=first.register(bus,10);assert.equal(listener!(3),13);assert.equal(listener!(4),17);assert.equal(remove(),'removed');assert.equal(listener,undefined);
    const [arrow,ordinary]=first.mixedThis('!');assert.equal(arrow.call({label:'wrong'}),'first!');assert.equal(ordinary.call({label:'right'},'?'),'right?');
    assert.equal(candidate.moduleTag(),'ScopeFixture');
    for(const failAt of [-1,0,5,11]){let calls=0,catches=0;const marker={},recovered={};
     const value=candidate.ordinaryTry(()=>{},()=>{if(calls++===failAt)throw marker},(error:unknown)=>{catches++;assert.equal(error,marker);return recovered});
     assert.equal(value,failAt<0?'ok':recovered);assert.equal(calls,failAt<0?12:failAt+1);assert.equal(catches,failAt<0?0:1);
    }
    const prefixError={},handlerError={};assert.throws(()=>candidate.ordinaryTry(()=>{throw prefixError},()=>{},()=>{throw Error('unexpected')}),error=>error===prefixError);
    assert.throws(()=>candidate.ordinaryTry(()=>{},()=>{throw prefixError},()=>{throw handlerError}),error=>error===handlerError);
   }
   const callback=nested.find(fn=>fn.displayName==='callback')!;
   const definition=readable.view.symbols.find(symbol=>symbol.role==='definition'&&symbol.target.resolution==='exact'&&symbol.target.entityKey===callback.entityKey)!;
   const resolved=await session.navigation.resolve({sourceUnitKey:unit.sourceUnitKey,sourceId:readable.view.sourceId,offset:definition.range.start});
   assert.deepEqual(resolved.target,{resolution:'exact',entityKey:callback.entityKey});
   const located=await session.navigation.locate(callback.entityKey);assert.equal(located[0]?.range?.start,definition.range.start);
   const renamed=await session.getSource({sourceUnitKey:unit.sourceUnitKey,nameOverlays:{[callback.entityKey]:'renamedCallback'}});
   assert.match(renamed.view.text,/(?:const |function )renamedCallback\b/);assert.equal(renamed.view.functions.find(fn=>fn.entityKey===callback.entityKey)?.scope?.parentEntityKey,callback.scope!.parentEntityKey);
   const registerFn=readable.view.functions.find(fn=>fn.displayName==='register')!;
   const listenerFn=nested.find(fn=>fn.displayName==='listener')!;
   const listenerIncoming=session.findReferences(listenerFn.entityKey,'incoming');
   assert.ok(listenerIncoming.items.some(item=>item.sourceKey===registerFn.entityKey&&item.relation==='call'&&item.certainty==='candidate'),
     'register(bus) passing listener into bus.on(listener) must be indexed as incoming callback call');
   const graphFromListener=session.callGraph(listenerFn.entityKey,{direction:'incoming',depth:2});
   assert.ok(graphFromListener.nodes.some(n=>n.entityKey===registerFn.entityKey),
     'callGraph incoming from closure must reach enclosing method');
   const publicClassUnitKey=unit.classes[0]!.classUnitKey;
   const classIncoming=session.findReferences(publicClassUnitKey,'incoming');
   assert.ok(classIncoming.items.some(item=>item.relation==='export'),
     'classUnitKey must receive export references directly');
  }finally{await session.close()}
  const ctxPath=join(path,'.arkreverse','headless-context.json');
  const oldCtx=JSON.parse(await readFile(ctxPath,'utf8'));
  await writeFile(ctxPath,JSON.stringify({...oldCtx,artifacts:oldCtx.artifacts.map((a:any)=>({...a,baselinePolicyVersion:3}))},null,2));
  const staleSession=await HeadlessProjectSession.open(path,{readOnly:true,workerPath});
  try{
    const avail=await staleSession.availability();
    assert.equal(avail.indexCoverage.current,false);
    assert.equal(avail.indexCoverage.requiresReindex,true);
  }finally{await staleSession.close()}
  const writable=await ProjectService.openForAnalysis(path,{readOnly:false});
  try{await new LightweightProjectPreparationService(writable).reindex({workerPath});}finally{await writable.close()}
  const upgradedSession=await HeadlessProjectSession.open(path,{readOnly:true,workerPath});
  try{
    const avail=await upgradedSession.availability();
    assert.equal(avail.indexCoverage.current,true);
    assert.equal(avail.indexCoverage.requiresReindex,false);
    assert.equal(avail.index,'ready');
  }finally{await upgradedSession.close()}
 }}finally{await rm(temporary,{recursive:true,force:true})}
});
