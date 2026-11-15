import assert from 'node:assert/strict';
import {access,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {runInNewContext} from 'node:vm';
import test from 'node:test';
import {HeadlessProjectSession,ProjectService,LightweightProjectPreparationService} from '../src/index.js';
import {sourceScript} from './source-script-helper.js';

test('official ABC keeps property names, literal contents, effect order and optional getter counts in both source modes',async t=>{
 const workspace=fileURLToPath(new URL('../../../../',import.meta.url)),workerPath=join(workspace,'build/dev/native/arkr-raw-inspect');
 try{await access(workerPath)}catch{t.skip('Native worker unavailable; pinned fixtures need no compiler');return;}
 const manifest=JSON.parse(await readFile(join(workspace,'fixtures/readable-ast/compiled.json'),'utf8'));
 const source=await readFile(join(workspace,manifest.source),'utf8'),sha=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
 assert.equal(sha(source),manifest.sourceSha256);
 const names=['readReservedProperty','readReservedFunctionProperty','readReservedTargetProperty','literalTemplate','interpolate','effectfulCondition','optional'];
 const original=runInNewContext(source.replace(/^export /gm,'')+'\n({'+names.join(',')+'})');
 const temporary=await mkdtemp(join(tmpdir(),'arkreverse-readable-ast-'));
 try{for(const fixture of manifest.fixtures){
  const bytes=Buffer.from(fixture.base64,'base64');assert.equal(sha(bytes),fixture.sha256);
  const input=join(temporary,fixture.id+'.abc'),root=join(temporary,fixture.id+'.arkr');await writeFile(input,bytes);
  const project=await ProjectService.create(root);try{await new LightweightProjectPreparationService(project).prepare({inputPath:input,workerPath})}finally{await project.close()}
  const session=await HeadlessProjectSession.open(root,{readOnly:true,workerPath});
  try{
   const unit=session.sourceUnits()[0]!,raw=await session.getSource({sourceUnitKey:unit.sourceUnitKey,mode:'low-level-js'}),readable=await session.getSource({sourceUnitKey:unit.sourceUnitKey});
   assert.equal(readable.view.syntax,'valid');assert.equal(readable.view.coverage.counts.generated,unit.functionCount);
   const readableApi=runInNewContext(raw.view.text+'\n'+sourceScript(readable.view.text)+'\n({'+names.join(',')+'})',{__ark_env:null},{timeout:500});
   const lowExpressions=names.map(name=>{const fn=unit.internalFunctions.find(fn=>fn.displayName===name)??unit.functions.find(fn=>fn.displayName===name);assert.ok(fn);
    const result=raw.result.functions.find(value=>value.rawFunctionEntityKey===fn.entityKey);assert.ok(result?.emittedName);return JSON.stringify(name)+':(...args)=>'+result.emittedName+'(null,null,undefined,undefined,...args)';});
   const lowApi=runInNewContext(raw.view.text+'\n({'+lowExpressions.join(',')+'})',{}, {timeout:500});
   for(const api of [lowApi,readableApi]){
    const value={__ark_thisValue:7,this:9,__ark_funcObj:11,__ark_newTarget:12};
    assert.equal(api.readReservedProperty(value),original.readReservedProperty(value));
    assert.equal(api.readReservedFunctionProperty(value),11);assert.equal(api.readReservedTargetProperty(value),12);
    assert.equal(api.literalTemplate(),original.literalTemplate());assert.equal(api.interpolate({label:'中文😀',count:7}),'中文😀:7');
    for(const first of [false,true]){const run=(candidate:any)=>{let calls=0;return {value:candidate.effectfulCondition(()=>++calls===1?first:false),get calls(){return calls}}};
     const a=run(api),b=run(original);assert.equal(a.value,b.value);assert.equal(a.calls,b.calls);}
    for(const nullish of [null,undefined])assert.equal(api.optional(nullish),undefined);
    const events:string[]=[],nested={get dispatcherName(){events.push('name');return 'Dispatcher'}};
    assert.equal(api.optional({get parameters(){events.push('parameters');return nested}}),'Dispatcher');assert.deepEqual(events,['parameters','name']);
    const marker={};assert.throws(()=>api.optional({get parameters(){throw marker}}),error=>error===marker);
   }
  }finally{await session.close()}
 }}finally{await rm(temporary,{recursive:true,force:true})}
});
