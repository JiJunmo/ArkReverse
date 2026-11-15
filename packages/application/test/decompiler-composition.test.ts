import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import { HeadlessProjectSession, LightweightProjectPreparationService, ProjectService } from '../src/index.js';
import { sourceScript } from './source-script-helper.js';

// Selected independently of the seven real records. Only owned controlled code executes.
test('held-out release/debug combinations preserve async captures, getters, iterator cleanup and evaluation order', async () => {
 const root=fileURLToPath(new URL('../../../../',import.meta.url)),workerPath=join(root,'build/dev/native/arkr-raw-inspect');
 const manifest=JSON.parse(await readFile(join(root,'fixtures/recovery-d6/compiled.json'),'utf8'));
 const hash=(v:string|Buffer)=>createHash('sha256').update(v).digest('hex');
 for(const source of manifest.sources)assert.equal(hash(await readFile(join(root,source.path))),source.sha256);
 const temporary=await mkdtemp(join(tmpdir(),'arkreverse-d6-'));
 try{for(const fixture of manifest.fixtures){
  const bytes=Buffer.from(fixture.base64,'base64');assert.equal(hash(bytes),fixture.sha256);
  const inputPath=join(temporary,fixture.id+'.abc'),projectPath=join(temporary,fixture.id+'.arkr');await writeFile(inputPath,bytes);
  const project=await ProjectService.create(projectPath);
  try{await new LightweightProjectPreparationService(project).prepare({inputPath,workerPath});}finally{await project.close();}
  const session=await HeadlessProjectSession.open(projectPath,{readOnly:true,workerPath});
  try{
   const unit=session.sourceUnits()[0]!,low=await session.getSource({sourceUnitKey:unit.sourceUnitKey,mode:'low-level-js'});
   const readable=await session.getSource({sourceUnitKey:unit.sourceUnitKey});
   assert.equal(readable.view.syntax,'valid');assert.equal(readable.view.coverage.counts.generated,unit.functionCount);
   assert.equal(readable.result.generation?.fallbackReason,null);
   assert.equal(readable.result.readableSource?.organization?.strategy,'creation-plan');
   assert.equal(readable.result.readableSource?.metrics.optimizationBudgetHits,0);
   const source=(await readFile(join(root,fixture.source),'utf8')).replace(/^export /gm,'');
   const original=runInNewContext(source+'\n({Ledger,scan,build})');
   const recovered=runInNewContext(low.view.text+'\n'+sourceScript(readable.view.text)+'\nfunc_main_0();({Ledger,scan,build})',{}, {timeout:1000});
   const initializer=unit.internalFunctions.find(fn=>fn.originalName==='func_main_0')!;
   const exports=unit.exports.filter(e=>e.localCellIndex!==null).map(e=>`${JSON.stringify(e.exportedName)}:__ark_loadLocalModule(${JSON.stringify(unit.moduleName)},${e.localCellIndex})`);
   const raw=runInNewContext(low.view.text+`\n__ark_createClosure(${JSON.stringify(initializer.entityKey)},null,'func_main_0',0)();({${exports}})`,{},{timeout:1000});
   const execute=async(api:any)=>{
    const events:string[]=[],ledger=new api.Ledger('owned'),read=ledger.makeReader(2),other=ledger.makeReader(40),results:unknown[]=[];
    results.push(ledger.label);
    results.push(await read(async()=>{events.push('await:1');return {get delta(){events.push('delta');return 3;},get label(){events.push('label');return 'a';}};},false));
    results.push(await read(async()=>{events.push('await:2');return null;},true));
    results.push(await other(async()=>{events.push('await:throw');throw Error('read-fail');},false));
    for(const fail of[false,true]){
     const iterable={*[Symbol.iterator](){try{yield 1;yield 2;yield 3;}finally{events.push('iterator:close');}}};
     try{results.push(api.scan(iterable,(v:unknown)=>{events.push('visit:'+v);if(fail&&v===2)throw Error('body');return v!==2;}));}
     catch(e){results.push((e as Error).message);}
    }
    for(const flag of[false,true])for(const factory of[undefined,()=>{events.push('fallback');return 0;}]){
     const object={get method(){events.push('method');return function(this:unknown,v:unknown){assert.equal(this,object);events.push('call:'+v);return v;};},get left(){events.push('left');return 5;},get right(){events.push('right');return 7;}};
     results.push(api.build(flag,object,factory));
    }
    return JSON.stringify({events,results});
   };
   const expected=await execute(original);assert.equal(await execute(raw),expected,fixture.id+': low');assert.equal(await execute(recovered),expected,fixture.id+': readable');
  }finally{await session.close();}
 }}finally{await rm(temporary,{recursive:true,force:true});}
});
