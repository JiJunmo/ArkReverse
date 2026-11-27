import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {access,mkdtemp,mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import test from 'node:test';
import {HeadlessProjectSession,ProjectService,LightweightProjectPreparationService} from '../src/index.js';

test('actual release/debug module tables link readable exports, imports, aliases and live snapshots',async t=>{
 const workspace=fileURLToPath(new URL('../../../../',import.meta.url)),worker=join(workspace,'build/dev/native/arkr-raw-inspect');
 try{await access(worker)}catch{t.skip('Native worker unavailable; pinned fixture needs no compiler');return}
 const manifest=JSON.parse(await readFile(join(workspace,'fixtures/v022-m3/compiled.json'),'utf8'));
 const sha=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');
 for(const source of manifest.sources)assert.equal(sha(await readFile(join(workspace,source.path))),source.sha256);
 const temporary=await mkdtemp(join(tmpdir(),'arkreverse-v022-m3-'));
 try{for(const fixture of manifest.fixtures){
  const bytes=Buffer.from(fixture.base64,'base64');assert.equal(sha(bytes),fixture.sha256);
  const input=join(temporary,fixture.id+'.abc'),path=join(temporary,fixture.id+'.arkr');await writeFile(input,bytes);
  const project=await ProjectService.create(path);
  try{await new LightweightProjectPreparationService(project).prepare({inputPath:input,workerPath:worker})}finally{await project.close()}
  const session=await HeadlessProjectSession.open(path,{readOnly:true,workerPath:worker});
  try{
   const units=session.sourceUnits();assert.equal(units.reduce((sum,unit)=>sum+unit.functionCount,0),18);
   for(const unit of units){const view=await session.getSource({sourceUnitKey:unit.sourceUnitKey});assert.equal(view.view.syntax,'valid');assert.equal(view.view.coverage.counts.generated,unit.functionCount);}
   const entry=units.find(unit=>unit.moduleName.endsWith('/entry;'))!;
   const dependency=units.find(unit=>unit.moduleName.endsWith('/dependency;'))!,stars=units.find(unit=>unit.moduleName.endsWith('/stars;'))!,state=units.find(unit=>unit.moduleName.endsWith('/state;'))!;
   const functions=[...entry.functions,...entry.internalFunctions];
   const evaluate=functions.find(fn=>fn.displayName==='evaluate')!,namespace=functions.find(fn=>fn.displayName==='namespace')!;
   const ctor=entry.classes.find(cls=>cls.displayName==='Entry')!.constructor;
   const twice=[...dependency.functions,...dependency.internalFunctions].find(fn=>fn.displayName==='twice')!;
   for(const renamed of [false,true]){
    const directory=join(temporary,fixture.id+(renamed?'-renamed':'-original'));await mkdir(directory);
    await writeFile(join(directory,'package.json'),'{"type":"module"}');
    const overlays=renamed?{[evaluate.entityKey]:'compute',[namespace.entityKey]:'utils',[ctor.entityKey]:'DefaultThing'}:undefined;
    const result=await session.getSource({sourceUnitKey:entry.sourceUnitKey,...(overlays?{nameOverlays:overlays}:{} )});
    assert.equal(result.view.syntax,'valid',JSON.stringify(result.view.diagnostics));
    assert.equal(result.view.coverage.counts.generated,entry.functionCount);
    assert.doesNotMatch(result.view.text,/←|const compute = compute|const live = live/);
    assert.match(result.view.text,/^import "\.\/setup";/m);assert.match(result.view.text,/export \{ twice as forwarded \} from "\.\/dependency"/);
    assert.match(result.view.text,/export \* from "\.\/stars"/);
    if(renamed){assert.match(result.view.text,/import \{ twice as compute_2 \}/);assert.match(result.view.text,/import \* as utils_2/);assert.match(result.view.text,/return utils_2;/);}
    const dep=await session.getSource({sourceUnitKey:dependency.sourceUnitKey});
    const star=await session.getSource({sourceUnitKey:stars.sourceUnitKey});
    assert.equal(dep.view.syntax,'valid');assert.equal(star.view.syntax,'valid');
    // Pure function/class dependency modules are also recovered. State and side-effect providers
    // remain original owned ESM: arbitrary module initializer execution is outside readable-source recovery.
    await writeFile(join(directory,'dependency'),dep.view.text);await writeFile(join(directory,'stars'),star.view.text);
    for(const name of ['setup','state'])await writeFile(join(directory,name),await readFile(join(workspace,`fixtures/v022-m3/${name}.js`)));
    await writeFile(join(directory,'entry.mjs'),result.view.text);
    (globalThis as any).M3Events=[];
    const api=await import(pathToFileURL(join(directory,'entry.mjs')).href);
    assert.deepEqual((globalThis as any).M3Events,['setup']);
    assert.equal(api.evaluate(4),8);assert.equal(api.aliasEvaluate,api.evaluate);assert.equal(api.forwarded(3),6);assert.equal(api.star(3),13);
    assert.equal(new api.default().value(6),12);assert.equal(api.make().value(),7);
    const ns=api.namespace();assert.equal(ns.twice,api.forwarded);
    assert.equal(api.read(),1);assert.equal(api.snapshot(()=>api.change(9)),1);assert.equal(api.read(),9);
    const marker={};assert.throws(()=>api.snapshot(()=>{throw marker}),error=>error===marker);
    const call=`return ${renamed?'compute_2':'compute'}(arg0);`,offset=result.view.text.indexOf(call)+7;assert.ok(offset>7);
    const symbol=result.view.symbols.find(symbol=>symbol.range.start===offset);assert.equal(symbol?.target.resolution,'exact');
    assert.ok(symbol?.target.resolution==='exact'&&symbol.target.entityKey===twice.entityKey);
    if(renamed){
     const ctorOffset=result.view.text.indexOf('new DefaultThing_2()')+4;
     const ctorSymbol=result.view.symbols.find(symbol=>symbol.range.start===ctorOffset);
     assert.ok(ctorSymbol?.target.resolution==='exact'&&ctorSymbol.target.entityKey===dependency.classes[0]!.constructor.entityKey);
    }
    for(const fn of result.view.functions.filter(fn=>fn.state==='generated')){
     assert.ok(fn.bodyRange);assert.equal(fn.bodyRange.sourceId,result.view.sourceId);assert.ok(fn.bodyRange.end<=result.view.text.length);
    }
   }
   const recoveredState=await session.getSource({sourceUnitKey:state.sourceUnitKey});
   assert.equal(recoveredState.view.diagnostics.some(item=>item.code==='SOURCE_MODULE_BINDING_PARTIAL'),false);
   assert.match(recoveredState.view.text,/let current;/);
   assert.match(recoveredState.view.text,/current = 1;/);
   assert.match(recoveredState.view.text,/current = arg0;/);
   assert.match(recoveredState.view.text,/export \{ current \}/);
  }finally{await session.close()}
 }}finally{delete(globalThis as any).M3Events;await rm(temporary,{recursive:true,force:true})}
});
