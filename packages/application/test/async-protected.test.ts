import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {runInNewContext} from 'node:vm';
import test from 'node:test';
import {HeadlessProjectSession,LightweightProjectPreparationService,ProjectService} from '../src/index.js';
import {sourceScript} from './source-script-helper.js';
import * as abc from '@arkreverse/abckit';
import * as sir from '@arkreverse/sir';
import {analyzeAsyncProtocol,nativeAsyncFlowOperations} from '@arkreverse/recover';

test('native async protected regions preserve rejection, early exits, sequential awaits and shared cleanup',async()=>{
 const root=fileURLToPath(new URL('../../../../',import.meta.url)),workerPath=join(root,'build/dev/native/arkr-raw-inspect');
 const manifest=JSON.parse(await readFile(join(root,'fixtures/async-protected/compiled.json'),'utf8'));
 const hash=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex');
 for(const source of manifest.sources)assert.equal(hash(await readFile(join(root,source.path))),source.sha256);
 const temporary=await mkdtemp(join(tmpdir(),'arkreverse-async-protected-'));
 try{for(const fixture of manifest.fixtures){
  const bytes=Buffer.from(fixture.base64,'base64');assert.equal(hash(bytes),fixture.sha256);
  const inputPath=join(temporary,fixture.id+'.abc'),projectPath=join(temporary,fixture.id+'.arkr');await writeFile(inputPath,bytes);
  const project=await ProjectService.create(projectPath);
  try{await new LightweightProjectPreparationService(project).prepare({inputPath,workerPath});}finally{await project.close();}
  const session=await HeadlessProjectSession.open(projectPath,{readOnly:true,workerPath});
  try{
   const unit=session.sourceUnits()[0]!,low=await session.getSource({sourceUnitKey:unit.sourceUnitKey,mode:'low-level-js'}),readable=await session.getSource({sourceUnitKey:unit.sourceUnitKey});
   assert.equal(readable.view.syntax,'valid');assert.equal(readable.view.coverage.counts.generated,unit.functionCount);
   for(const name of['load','sequence','update']){
    const fn=readable.result.functions.find(fn=>fn.displayName.endsWith('#'+name))!;assert.ok(fn);
    assert.equal(fn.controlFlow?.strategy,'region-reduction',name);assert.equal(fn.controlFlow?.localDispatchers,0);
    const text=readable.view.text.slice(fn.functionSpan!.start.offset,fn.functionSpan!.end.offset);
    assert.doesNotMatch(text,/__ark_dispatchState|if \(2 == 1\)/);
    if(name==='update')assert.match(text,/finally \{/);else assert.match(text,/await /);
   }
   const source=(await readFile(join(root,fixture.source),'utf8')).replace(/^export /gm,'');
   const original=runInNewContext(source+'\nProtocolTask');
   const recovered=runInNewContext(low.view.text+'\n'+sourceScript(readable.view.text)+'\nfunc_main_0();ProtocolTask',{}, {timeout:1000});
   const initializer=unit.internalFunctions.find(fn=>fn.originalName==='func_main_0')!;
   const exported=unit.exports.find(e=>e.exportedName==='ProtocolTask')!;
   const raw=runInNewContext(low.view.text+`\n__ark_createClosure(${JSON.stringify(initializer.entityKey)},null,'func_main_0',0)();__ark_loadLocalModule(${JSON.stringify(unit.moduleName)},${exported.localCellIndex})`,{},{timeout:1000});
   const scenarios=['ok','missing','acquire-throw','acquire-reject','query-get','query-throw','query-reject','count','notify','report',
    'first','second','write-first','write-second','position','value','insert','update','close-get','close-call'];
   const execute=async(Ctor:any,name:string,scenario:string)=>{
    const events:string[]=[],marker=new Error('owned:'+scenario);const fail=(at:string)=>{events.push(at);if(at===scenario)throw marker;};
    const rows={get count(){fail('count');return 3;},first(){fail('position');return scenario!=='insert';},value(){fail('value');return 0;},get close(){fail('close-get');return function(this:unknown){assert.equal(this,rows);fail('close-call');};}};
    const store={get query(){fail('query-get');return function(this:unknown){assert.equal(this,store);fail('query-throw');return name==='update'?rows:scenario==='query-reject'?Promise.reject(marker):Promise.resolve(rows);};},
     write(value:string){fail('write-'+value);return Promise.resolve();},insert(){fail('insert');},update(){fail('update');}};
    const acquire=()=>{fail('acquire-throw');return scenario==='acquire-reject'?Promise.reject(marker):Promise.resolve(scenario==='missing'?null:store);};
    const report=(value:unknown)=>{events.push('report:'+value);if(scenario==='report')throw marker;};
    const notify=(value:unknown)=>{events.push(value===rows?'notify:rows':'notify:null');if(scenario==='notify')throw marker;};
    const read=(value:string)=>{fail(value);return Promise.resolve(value);};
    let result='resolved';try{const task=new Ctor();if(name==='load')await task.load(acquire,report,notify);else if(name==='sequence')await task.sequence(acquire,read,report);else await task.update(store,1,report);}
    catch(error){result=error===marker?'marker':String(error);}
    return JSON.stringify({events,result});
   };
   for(const name of['load','sequence','update'])for(const scenario of scenarios){const expected=await execute(original,name,scenario);
    assert.equal(await execute(raw,name,scenario),expected,fixture.id+': low '+name+':'+scenario);
    assert.equal(await execute(recovered,name,scenario),expected,fixture.id+': readable '+name+':'+scenario);}

   // Analyze the actual official compiler shape, then mutate it to test rejection
   // boundaries. No real application business functions are executed.
   const target=unit.classes.flatMap(cls=>cls.methods).find(fn=>fn.displayName==='load')!;
   const random=await abc.AbcRandomAccessSession.open(inputPath,{workerPath});
   try{
    await random.readRecordCatalogPage({recordEntityId:target.originalRecordEntityId});const loaded=await random.readFunction(target.entityKey);
    const parent=abc.createEntityKey({artifactId:random.artifactId,formatNamespace:random.formatNamespace,entityKind:'class',rawEntityId:target.originalRecordEntityId});
    const rawFn=abc.toRawSnapshotFunction(loaded.function,parent),cfg=abc.buildBytecodeCfg(rawFn),semantics=(await abc.loadBytecodeSemanticsCatalogForVersion(fixture.abcVersion))!;
    const imported=sir.importRawCfgFunction(rawFn,cfg,semantics,{artifactId:random.artifactId,rawSnapshotId:'async-protected',bytecodeCfgSnapshotId:'async-protected',profileId:semantics.profileId,moduleName:unit.moduleName,role:'method',stringsByEntityId:new Map(loaded.referencedStrings.map(s=>[s.entityId,s]))});
    const fn=sir.lowerSir(sir.buildSir(imported),semantics).functions[0]!,protocol=analyzeAsyncProtocol(fn,true),transparent=nativeAsyncFlowOperations(fn,protocol);
    assert.equal(protocol.reasons.length,0);assert.ok(transparent.size>0);
    for(const op of fn.operations.filter(op=>op.kind==='Async.AwaitUncaught'))assert.equal(transparent.has(op.operationId),false,'await must retain rejection inside the user catch');
    const resolve=fn.operations.find(op=>op.kind==='Async.Resolve')!,constant=fn.operations.find(op=>op.kind==='Literal.Undefined')!.resultValueIds[0]!;
    const wrongContext={...fn,operations:fn.operations.map(op=>op===resolve?{...op,operandValueIds:op.operandValueIds.map((v,i)=>op.operandRoles[i]==='asyncContext'?constant:v)}:op)};
    assert.equal(nativeAsyncFlowOperations(wrongContext,analyzeAsyncProtocol(wrongContext,true)).has(resolve.operationId),false);
    assert.equal(nativeAsyncFlowOperations(fn,{...protocol,reasons:['unknown protocol']}).size,0);
    assert.ok(protocol.branchOverridesByBlockId.size>=2,'both sequential awaits must have proven native resume branches');
    const definitions=new Map(fn.operations.flatMap(op=>op.resultValueIds.map(id=>[id,op] as const)));
    const origin=(id:string):sir.SirOperation|undefined=>{
     const op=definitions.get(id);return op?.kind==='Core.Move'?origin(op.operandValueIds[0]!):op;
    };
    const [branchId]=protocol.branchOverridesByBlockId.keys(),branch=fn.blocks.find(block=>block.blockId===branchId)!;
    const control=fn.operations.find(op=>op.operationId===branch.operationIds.at(-1))!,comparison=origin(control.operandValueIds[0]!)!;
    const literal=comparison.operandValueIds.map(origin).find(op=>op?.kind==='Literal.Integer')!;
    assert.ok(literal);
    const wrongNormalMode={...fn,operations:fn.operations.map(op=>op===literal?{...op,immediates:op.immediates.map((value,index)=>index===0?{...value,value:'2'}:value)}:op)};
    assert.equal(analyzeAsyncProtocol(wrongNormalMode,true).branchOverridesByBlockId.has(branchId!),false,'a branch throwing on normal mode must remain');
    const unknownComparison={...fn,operations:fn.operations.map(op=>op===comparison?{...op,operandValueIds:op.operandValueIds.map(id=>origin(id)===literal?constant:id)}:op)};
    assert.equal(analyzeAsyncProtocol(unknownComparison,true).branchOverridesByBlockId.has(branchId!),false,'an unknown or nonnumeric comparison must remain');
   }finally{await random.close();}
  }finally{await session.close();}
 }}finally{await rm(temporary,{recursive:true,force:true});}
});
