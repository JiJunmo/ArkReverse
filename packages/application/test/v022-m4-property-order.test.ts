import assert from 'node:assert/strict';
import {access,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {runInNewContext} from 'node:vm';
import test from 'node:test';
import {HeadlessProjectSession,LightweightProjectPreparationService,ProjectService} from '../src/index.js';
import {sourceScript} from './source-script-helper.js';

test('M4 raw dynamic property loads preserve receiver/key order in both source modes',async t=>{
 const workspace=fileURLToPath(new URL('../../../../',import.meta.url)),worker=join(workspace,'build/dev/native/arkr-raw-inspect');
 try{await access(worker)}catch{t.skip('Native worker unavailable');return}
 const manifest=JSON.parse(await readFile(join(workspace,'fixtures/v022-m4/compiled.json'),'utf8'));
 const sha=(value:Buffer|string)=>createHash('sha256').update(value).digest('hex');
 assert.equal(sha(await readFile(join(workspace,manifest.source))),manifest.sourceSha256);
 const temporary=await mkdtemp(join(tmpdir(),'arkreverse-v022-m4-'));
 try{for(const fixture of manifest.fixtures){
  const bytes=Buffer.from(fixture.base64,'base64');assert.equal(sha(bytes),fixture.sha256);
  const input=join(temporary,fixture.id+'.abc'),path=join(temporary,fixture.id+'.arkr');await writeFile(input,bytes);
  const project=await ProjectService.create(path);
  try{await new LightweightProjectPreparationService(project).prepare({inputPath:input,workerPath:worker})}finally{await project.close()}
  const session=await HeadlessProjectSession.open(path,{readOnly:true,workerPath:worker});
  try{const unit=session.sourceUnits()[0]!;
   for(const mode of ['readable-js','low-level-js'] as const){
    const result=await session.getSource({sourceUnitKey:unit.sourceUnitKey,mode});assert.equal(result.view.syntax,'valid');assert.equal(result.view.coverage.counts.generated,4);
    const runtime=sourceScript(result.view.text);
    for(const name of ['readKey','readFirst','writeKey']){
     const fn=result.result.functions.find(fn=>fn.displayName.includes(name))!;
     const implementation=mode==='readable-js'?name:fn.emittedName;
     const evaluate=(values:Record<string,unknown>,args:string)=>runInNewContext(`${runtime}\n${implementation}(${mode==='low-level-js'?'null,null,undefined,undefined,':''}${args})`,values,{timeout:500});
     const events:string[]=[],key=Symbol('key'),object=new Proxy({[key]:7,0:9},{get(target,k){events.push('get');return Reflect.get(target,k)},set(target,k,v){events.push('set');return Reflect.set(target,k,v)}});
     if(name==='readKey'){assert.equal(evaluate({object,key},'object,key'),7);assert.deepEqual(events,['get']);assert.throws(()=>evaluate({},'null,"x"'),error=>(error as Error).name==='TypeError')}
     if(name==='readFirst'){assert.equal(evaluate({object},'object'),9);assert.deepEqual(events,['get']);assert.equal(evaluate({},'[]'),undefined)}
     if(name==='writeKey'){assert.equal(evaluate({object,key},'object,key,11'),11);assert.deepEqual(events,['set','get'])}
    }
   }
  }finally{await session.close()}
 }}finally{await rm(temporary,{recursive:true,force:true})}
});
