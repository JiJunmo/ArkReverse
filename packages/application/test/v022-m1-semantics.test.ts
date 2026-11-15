import {sourceScript} from './source-script-helper.js';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {access,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {runInNewContext} from 'node:vm';
import test from 'node:test';
import {HeadlessProjectSession,ProjectService,LightweightProjectPreparationService} from '../src/index.js';

test('M1 actual release/debug ABC preserve rest arguments, spread construction and module context', async t=>{
 const workspace=fileURLToPath(new URL('../../../../',import.meta.url)), worker=join(workspace,'build/dev/native/arkr-raw-inspect');
 try{await access(worker)}catch{t.skip('Native worker unavailable; pinned fixtures do not need compiler');return;}
 const manifest=JSON.parse(await readFile(join(workspace,'fixtures/v022-m1/compiled.json'),'utf8'));
 const source=await readFile(join(workspace,manifest.source),'utf8');
 const hash=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex');
 assert.equal(hash(source),manifest.sourceSha256);
 const temporary=await mkdtemp(join(tmpdir(),'arkreverse-v022-m1-'));
 try{for(const fixture of manifest.fixtures){
  const bytes=Buffer.from(fixture.base64,'base64');assert.equal(hash(bytes),fixture.sha256);assert.equal([...bytes.subarray(12,16)].join('.'),fixture.abcVersion);
  const input=join(temporary,fixture.id+'.abc'),path=join(temporary,fixture.id+'.arkr');await writeFile(input,bytes);
  const project=await ProjectService.create(path);
  try{await new LightweightProjectPreparationService(project).prepare({inputPath:input,workerPath:worker})}finally{await project.close()}
  const session=await HeadlessProjectSession.open(path,{readOnly:true,workerPath:worker});
  try{
   const [unit]=session.sourceUnits();assert.ok(unit);
   const raw=await session.getSource({sourceUnitKey:unit.sourceUnitKey,mode:'low-level-js'});
   assert.equal(raw.view.coverage.counts.generated,raw.view.coverage.totalFunctions,JSON.stringify(raw.view.diagnostics));
   const init=raw.result.functions.find(f=>f.displayName==='func_main_0');assert.ok(init);
   const moduleName=unit.moduleName;
   let value=1;const dependency=Object.freeze({get value(){return value}});
   function Parent(this:any,...args:unknown[]){this.args=args;this.target=new.target;}
   const loaderCalls:unknown[][]=[];let loaderFailure:unknown=null;
   const api=runInNewContext(`${raw.view.text}\n__ark_moduleNamespaces[${JSON.stringify(moduleName)}]={ './dependency': dependency };
    __ark_entryFunctions[${JSON.stringify(init.rawFunctionEntityKey)}]();
    ({${unit.exports.map(e=>{const index='localCellIndex' in e?e.localCellIndex:undefined;assert.equal(typeof index,'number');return JSON.stringify(e.exportedName)+':__ark_moduleCells['+JSON.stringify(moduleName)+']['+index+']'}).join(',')}})`,
    {M1Base:Parent,dependency,__ark_importModule:(request:string,owner:string)=>{loaderCalls.push([request,owner]);if(loaderFailure!==null)throw loaderFailure;return dependency;}},{timeout:1000});
   const original=runInNewContext(source.replace(/^import .*;$/gm,'').replace(/^export /gm,'')+'\n({tail,all,wide,SpreadChild})',{M1Base:Parent,dependency});
   for(const args of [[],[undefined],[1],[1,2,3],[{},null,undefined,4]]){
    assert.deepEqual(Array.from(api.tail(...args)),Array.from(original.tail(...args)));
    assert.deepEqual(Array.from(api.all(...args)),Array.from(original.all(...args)));
    const child=new api.SpreadChild(...args);assert.deepEqual(Array.from(child.args),args);assert.equal(child.target,api.SpreadChild);
   }
   const first=api.all(1),second=api.all(1);assert.notEqual(first,second);first[0]=99;assert.equal(second[0],1);
   const many=Array.from({length:263},(_,i)=>i);
   assert.deepEqual(Array.from(api.wide(...many)),Array.from(original.wide(...many)));
   assert.deepEqual(Array.from(api.wide(1)),[]);
   function GrandChild(this:any,...args:unknown[]){return Reflect.construct(api.SpreadChild,args,new.target!)}
   GrandChild.prototype=Object.create(api.SpreadChild.prototype);
   const grand=Reflect.construct(api.SpreadChild,[1,2],GrandChild);assert.equal(grand.target,GrandChild);assert.equal(Object.getPrototypeOf(grand),GrandChild.prototype);
   const replacement={replacement:true};function Replacing(){return replacement}
   Object.setPrototypeOf(api.SpreadChild,Replacing);assert.equal(new api.SpreadChild(),replacement);Object.setPrototypeOf(api.SpreadChild,Parent);
   const marker=new Error('parent');function Throwing(){throw marker}
   Object.setPrototypeOf(api.SpreadChild,Throwing);assert.throws(()=>new api.SpreadChild(),e=>e===marker);Object.setPrototypeOf(api.SpreadChild,Parent);
   assert.equal(api.namespace(),dependency);value=9;assert.equal(api.namespace().value,9);
   const order:string[]=[];const promise=api.load({toString(){order.push('specifier');return './dependency'}});
   order.push('returned');assert.deepEqual(order,['returned']);assert.equal(await promise,dependency);assert.deepEqual(order,['returned','specifier']);
   assert.deepEqual(loaderCalls,[['./dependency',moduleName]]);
   const conversionError={error:true};await assert.rejects(api.load({toString(){throw conversionError}}),e=>e===conversionError);
   await assert.rejects(api.load(Symbol('bad')),e=>(e as Error).name==='TypeError');
   const loaderError={load:true};loaderFailure=loaderError;await assert.rejects(api.load('./error'),e=>e===loaderError);loaderFailure=null;
   const loadBody=raw.result.functions.find(f=>f.displayName.includes('load'))!;
   const unconfigured=runInNewContext(raw.view.text+'\n'+loadBody.emittedName+'(null,null,undefined,undefined,"./missing")');
   await assert.rejects(unconfigured,/Dynamic module loader is not supplied/);
   const spread=runInNewContext(raw.view.text+'\n__ark_superSpread');
   const events:string[]=[];function Target(){}
   function ObservedParent(this:any,...args:unknown[]){events.push('parent');this.args=args;this.target=new.target;}
   const functionObject=new Proxy(function(){},{getPrototypeOf(){events.push('prototype');return ObservedParent;}});
   const argumentsArray=[1,2];argumentsArray[Symbol.iterator]=function*(){events.push('iterator');yield 3;yield 4;return undefined;};
   const observed=spread(functionObject,Target,argumentsArray);
   assert.deepEqual(events,['prototype','iterator','parent']);assert.deepEqual(Array.from(observed.args),[3,4]);assert.equal(observed.target,Target);
   events.length=0;const invalid=Object.setPrototypeOf(function(){},{});
   assert.throws(()=>spread(invalid,Target,argumentsArray),e=>(e as Error).name==='TypeError');assert.deepEqual(events,[]);
   const readable=await session.getSource({sourceUnitKey:unit.sourceUnitKey});assert.equal(readable.view.syntax,'valid');
   const readableApi=runInNewContext(raw.view.text+'\n'+sourceScript(readable.view.text)+'\n({all,tail,wide})',{M1Base:Parent});
   assert.deepEqual(Array.from(readableApi.all(1,2,3)),[1,2,3]);assert.deepEqual(Array.from(readableApi.tail(1,2,3)),[2,3]);
   // The actual wide opcode, not just its catalog alias, is exercised by this pair.
   const wide=unit.functions.find(f=>f.displayName==='wide')??unit.internalFunctions.find(f=>f.displayName==='wide');assert.ok(wide);
   const page=await session.pandaPage({functionEntityKey:wide.entityKey,instructionOffset:0,instructionLimit:500});
   assert.ok(page.instructions.some(i=>i.opcode.name==='WIDE_COPYRESTARGS_PREF_IMM16'));
  }finally{await session.close()}
 }}finally{await rm(temporary,{recursive:true,force:true})}
});
