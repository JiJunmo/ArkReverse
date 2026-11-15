import {sourceScript} from './source-script-helper.js';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {access,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {runInNewContext} from 'node:vm';
import test from 'node:test';
import {AbcRandomAccessSession} from '@arkreverse/abckit';
import {HeadlessProjectSession,ProjectService,LightweightProjectPreparationService,DecompilerSessionService} from '../src/index.js';

test('M2 actual release/debug ABC preserve nested exceptions, cleanup, object methods and old namespace metadata', async t=>{
 const workspace=fileURLToPath(new URL('../../../../',import.meta.url)),worker=join(workspace,'build/dev/native/arkr-raw-inspect');
 try{await access(worker)}catch{t.skip('Native worker unavailable; pinned fixtures do not need compiler');return}
 const manifest=JSON.parse(await readFile(join(workspace,'fixtures/v022-m2/compiled.json'),'utf8'));
 const source=await readFile(join(workspace,manifest.source),'utf8');
 const sha=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex');assert.equal(sha(source),manifest.sourceSha256);
 const temporary=await mkdtemp(join(tmpdir(),'arkreverse-v022-m2-'));
 try{for(const fixture of manifest.fixtures){
  const bytes=Buffer.from(fixture.base64,'base64');assert.equal(sha(bytes),fixture.sha256);
  const input=join(temporary,fixture.id+'.abc'),path=join(temporary,fixture.id+'.arkr');await writeFile(input,bytes);
  const project=await ProjectService.create(path);
  let prepared:Awaited<ReturnType<LightweightProjectPreparationService['prepare']>>;
  try{prepared=await new LightweightProjectPreparationService(project).prepare({inputPath:input,workerPath:worker})}finally{await project.close()}
  const session=await HeadlessProjectSession.open(path,{readOnly:true,workerPath:worker});
  try{
   const [unit]=session.sourceUnits();assert.ok(unit);
   const raw=await session.getSource({sourceUnitKey:unit.sourceUnitKey,mode:'low-level-js'});
   assert.equal(raw.view.coverage.counts.generated,raw.view.coverage.totalFunctions,JSON.stringify(raw.result.functions.filter(f=>f.status!=='emitted')));
   const loop=raw.view.functions.find(fn=>fn.displayName.includes('looping'));assert.ok(loop?.bodyRange);
   assert.ok(loop.bodyRange.end-loop.bodyRange.start<80_000,'handler paths must not expand exponentially');
   const init=raw.result.functions.find(f=>f.displayName==='func_main_0');assert.ok(init);
   const dependency=Object.freeze({marker:true});
   const suffix=`\n__ark_moduleNamespaces[${JSON.stringify(unit.moduleName)}]={'./dependency': dependency};
    __ark_entryFunctions[${JSON.stringify(init.rawFunctionEntityKey)}]();
    ({${unit.exports.map(e=>{const index='localCellIndex' in e?e.localCellIndex:undefined;assert.equal(typeof index,'number');return JSON.stringify(e.exportedName)+':__ark_moduleCells['+JSON.stringify(unit.moduleName)+']['+index+']'}).join(',')}})`;
   const original=runInNewContext(source.replace(/^import .*;$/gm,'').replace(/^export /gm,'')+'\n({nested,override,catching,make,namespace,awaited,looping,incrementing})',{dependency});
   const readable=await session.getSource({sourceUnitKey:unit.sourceUnitKey});assert.equal(readable.view.syntax,'valid');
   const api=runInNewContext(raw.view.text+suffix,{dependency},{timeout:1000});
   for(const [candidateIndex,candidate] of [api,runInNewContext(raw.view.text+'\n'+sourceScript(readable.view.text)+'\n({nested,override,catching,make,namespace,awaited,looping,incrementing})',{dependency,__ark_env:null},{timeout:1000})].entries()){
    for(const throwing of [false,true]){
     const marker={},result={};
     const action=()=>{if(throwing)throw marker;return result};
     const left:string[]=[],right:string[]=[];
     assert.equal(candidate.nested(action,left),original.nested(action,right));assert.deepEqual(left,right);
     for(const cleanupThrows of [false,true]){
      const cleanupMarker={},cleanupResult={},cleanup=()=>{if(cleanupThrows)throw cleanupMarker;return cleanupResult};
      left.length=0;right.length=0;
      assert.equal(candidate.override(action,cleanup,left),original.override(action,cleanup,right));assert.deepEqual(left,right);
      for(const recoverThrows of [false,true]){
       const recoverMarker={};
       const recovered={};const run=(implementation:any)=>{const events:string[]=[];
        const value=implementation.catching(()=>{events.push('body');return action()},(error:unknown)=>{events.push('recover');assert.equal(error,marker);if(recoverThrows)throw recoverMarker;return recovered},()=>{events.push('cleanup');return cleanup()});return {value,events}};
       const a=run(candidate),b=run(original);assert.equal(a.value,b.value,`${fixture.id}/${candidateIndex===0?'low-level':'readable'}/${throwing}/${cleanupThrows}/${recoverThrows}`);assert.deepEqual(a.events,b.events);
      }
     }
    }
    for (const mode of ['value','throw','reject','thenable'] as const) {
     const marker={},value={},left:string[]=[],right:string[]=[];
     const action=()=>{if(mode==='throw')throw marker;if(mode==='reject')return Promise.reject(marker);
      if(mode==='thenable')return {then(_resolve:unknown,reject:(error:unknown)=>void){reject(marker)}};return value};
     assert.equal(await candidate.awaited(action,left),await original.awaited(action,right));assert.deepEqual(left,right);
    }
    for (const failAt of [-1,2]) {
     const marker={},left:unknown[]=[],right:unknown[]=[];
     const run=(implementation:any,events:unknown[])=>{let calls=0;return implementation.looping(3,(index:number)=>{
      assert.ok(++calls<=20,'loop failed to progress');events.push('tick:'+index);if(index===failAt)throw marker;
     },events)};
     assert.equal(run(candidate,left),run(original,right));assert.deepEqual(left,right);
    }
    for (const value of [1,1n,-0,NaN,Number.MAX_VALUE]) assert.equal(candidate.incrementing(value),original.incrementing(value));
    const conversionMarker={};assert.equal(candidate.incrementing({valueOf(){throw conversionMarker}}),conversionMarker);
    let conversions=0;assert.equal(candidate.incrementing({valueOf(){conversions++;return 4n}}),5n);assert.equal(conversions,1);
    assert.equal(candidate.incrementing(Symbol('invalid')).name,'TypeError');
    const object=candidate.make(5),other=candidate.make(20);assert.notEqual(object,other);assert.notEqual(object.add,other.add);
    assert.equal(object.add(2),10);assert.equal(object.add.call({constant:8},2),15);assert.equal(other.add(1),24);
    object.change(7);assert.equal(object.value,7);object.value=12;assert.equal(object.add(1),16);assert.equal(other.value,20);
    assert.equal(object.invoke((receiver:unknown)=>receiver),object);const thrown={};assert.throws(()=>object.invoke(()=>{throw thrown}),e=>e===thrown);
    const parent={inherited(this:any,value:number){return this.constant+value+100}};Object.setPrototypeOf(object,parent);
    assert.equal(object.inherited.call({constant:9},2),111);
    for(const name of ['add','change','invoke','inherited']){assert.equal(object[name].name,name);assert.equal(object[name].length,1);assert.throws(()=>new object[name](),e=>(e as Error).name==='TypeError')}
    const descriptor=Object.getOwnPropertyDescriptor(object,'value')!;assert.equal(typeof descriptor.get,'function');assert.equal(typeof descriptor.set,'function');assert.equal(descriptor.enumerable,true);assert.equal(descriptor.configurable,true);
    const constructed=new object.callable(14);assert.equal(constructed.value,14);
    assert.equal(candidate.namespace(),dependency);
   }
   // A copied old summary deliberately lacks moduleRequests. Recovery must fetch exactly the owning record.
   const reader=await AbcRandomAccessSession.open(input,{workerPath:worker});
   try{
    const first=await reader.readRecordCatalogPage();const owner=first.records.find(r=>r.name===unit.moduleName)!;assert.ok(owner);
    const selected=await reader.readRecordCatalogPage({recordEntityId:owner.entityId});assert.equal(selected.total,1);assert.equal(selected.records[0]!.entityId,owner.entityId);
    await assert.rejects(reader.readRecordCatalogPage({recordEntityId:'0'}),/not a record/);
   }finally{await reader.close()}
   // Preparation persists immutable context/catalog; remove request tables only from a caller-owned copy.
   const {catalog,recoveryContext,abcPath}=await loadPreparedContext(path,prepared,unit.sourceUnitKey);
   const legacy={...recoveryContext,modules:recoveryContext.modules.map((module:any)=>{const {moduleRequests:_requests,...rest}=module;return rest})};
   // Rehash the deliberately reduced summary through the public context builder.
   const {buildRecoveryContextV1}=await import('@arkreverse/recover');
   const old=buildRecoveryContextV1(legacy.artifactId,[],legacy.functions,legacy.modules);
   const oldCatalog={...catalog,recoveryContextId:old.contextId};
   const before=JSON.stringify(old);
   const recovered=await new DecompilerSessionService().decompileSourceUnit({abcPath,catalog:oldCatalog,sourceUnitKey:unit.sourceUnitKey,recoveryContext:old,workerPath:worker});
   assert.equal(JSON.stringify(old),before);assert.equal(recovered.coverage.emittedFunctions,recovered.coverage.functions,JSON.stringify(recovered.functions.filter(f=>f.status!=='emitted')));
   const emptyModules=buildRecoveryContextV1(old.artifactId,[],old.functions,[]);
   const withoutModule=await new DecompilerSessionService().decompileSourceUnit({abcPath,
    catalog:{...catalog,recoveryContextId:emptyModules.contextId},sourceUnitKey:unit.sourceUnitKey,
    recoveryContext:emptyModules,workerPath:worker});
   assert.equal(withoutModule.coverage.emittedFunctions,withoutModule.coverage.functions,JSON.stringify(withoutModule.functions.filter(f=>f.status!=='emitted')));

  }finally{await session.close()}
 }}finally{await rm(temporary,{recursive:true,force:true})}
});

async function loadPreparedContext(path:string,prepared:any,sourceUnitKey:string):Promise<any>{
 const artifact=prepared.artifacts[0];
 const objectPath=(id:string)=>join(path,'objects','sha256',id.slice(7,9),id.slice(7));
 const catalog=JSON.parse(await readFile(objectPath(artifact.catalogArtifactId),'utf8'));
 assert.ok(catalog.units.some((unit:any)=>unit.sourceUnitKey===sourceUnitKey));
 return {catalog,recoveryContext:JSON.parse(await readFile(objectPath(artifact.recoveryContextArtifactId),'utf8')),
  abcPath:objectPath(artifact.abcArtifactId)};
}
