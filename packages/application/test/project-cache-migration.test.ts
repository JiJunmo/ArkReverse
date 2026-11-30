import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createCodeCacheKey } from '@arkreverse/protocol';
import type { SourceUnitCatalogV1 } from '@arkreverse/source';
import { HeadlessProjectSession, LightweightProjectPreparationService, ProjectService, publishHeadlessProjectContext,
 type HeadlessProjectContextV1 } from '../src/index.js';

// Simulates stale catalog presentation and an old final-code entry, not an old
// executable engine. Original immutable artifacts and user annotations survive.
test('old project refreshes member facts, rejects stale readable cache and retains annotations and PC navigation',async()=>{
 const root=fileURLToPath(new URL('../../../../',import.meta.url)),workerPath=join(root,'build/dev/native/arkr-raw-inspect');
 const manifest=JSON.parse(await readFile(join(root,'fixtures/creation-d1/compiled.json'),'utf8'));
 const fixture=manifest.fixtures.find((f:any)=>!f.id.startsWith('dynamic'));
 const temporary=await mkdtemp(join(tmpdir(),'arkreverse-d7-')),path=join(temporary,'old.arkr'),inputPath=join(temporary,'owned.abc');
 try{
  await writeFile(inputPath,Buffer.from(fixture.base64,'base64'));
  const project=await ProjectService.create(path);
  try{
   await new LightweightProjectPreparationService(project).prepare({inputPath,workerPath});
   const context=JSON.parse(await readFile(join(path,'.arkreverse/headless-context.json'),'utf8'))as HeadlessProjectContextV1;
   const descriptor=context.artifacts[0]!;
   const catalog=JSON.parse(await readFile(project.artifacts.objectPath(descriptor.catalogArtifactId),'utf8'))as SourceUnitCatalogV1;
   const stale={...catalog,units:catalog.units.map(unit=>({...unit,classes:unit.classes.map(cls=>({...cls,methods:cls.methods.map(fn=>
     fn.memberKind==='getter'||fn.memberKind==='setter'?{...fn,memberKind:'method',displayName:'old_'+fn.displayName}:fn)}))}))};
   const imported=await project.importBytes(Buffer.from(JSON.stringify(stale)),'stale-catalog.json');
   await publishHeadlessProjectContext(project,[{...descriptor,catalogArtifactId:imported.artifact.artifactId}]);
   const key=createCodeCacheKey({sourceUnitKey:catalog.units[0]!.sourceUnitKey,...descriptor.cacheIdentity,
    coreBuildId:descriptor.cacheIdentity.coreBuildId+'/readable-expression-recovery-d5-3/semantic'});
   await project.codeCache.put({schemaVersion:1,kind:'final-source-cache-value',cacheKey:key,sourceUnitKey:catalog.units[0]!.sourceUnitKey,sourceId:'sha256:'+fixture.sha256,text:'throw new Error("stale D5 cache must not be served");',metadata:{}});
  }finally{await project.close();}
  const runs=await readdir(join(path,'runs'));
  let session=await HeadlessProjectSession.open(path,{workerPath});let sourceUnitKey='',entityKey='',text='',revision=0;
  try{
   const unit=session.sourceUnits()[0]!;sourceUnitKey=unit.sourceUnitKey;
   const getter=unit.classes.flatMap(cls=>cls.methods).find(fn=>fn.memberKind==='getter')!;assert.ok(getter);entityKey=getter.entityKey;
   assert.doesNotMatch(getter.displayName,/^old_/);
   const cold=await session.getSource({sourceUnitKey});assert.equal(cold.cacheStatus,'generated');assert.doesNotMatch(cold.view.text,/stale D5/);
   const warm=await session.getSource({sourceUnitKey});assert.equal(warm.cacheStatus,'memory-hit');assert.equal(warm.view.text,cold.view.text);
   const symbol=cold.view.symbols.find(s=>s.role==='definition'&&s.target.resolution==='exact'&&s.target.entityKey===entityKey)!;
   assert.ok(symbol);assert.equal((await session.navigation.resolve({sourceUnitKey,sourceId:cold.view.sourceId,offset:symbol.range.start})).target.resolution,'exact');
   const origin=cold.view.origins.find(o=>'range'in o&&o.locations.some(l=>l.functionEntityKey===entityKey));assert.ok(origin&&'locations'in origin);
   const location=origin.locations.find(l=>l.functionEntityKey===entityKey)!;
   const located=await session.navigation.locate(entityKey,'readable-js',location.startPc);assert.notEqual(located[0]!.precision,'function');
   const low=await session.navigation.locate(entityKey,'low-level-js',location.startPc);assert.ok(low[0]!.range);
   session.setAnnotation({entityKey,kind:'rename',value:'chosenGetter',expectedRevision:session.annotations.snapshot().revision});
   session.setAnnotation({entityKey,kind:'comment',value:'用户批注保留',expectedRevision:session.annotations.snapshot().revision});
   const renamed=await session.getFinalSource({sourceUnitKey});text=renamed.view.text;revision=session.annotations.snapshot().revision;
   assert.match(text,/get chosenGetter\(/);
  }finally{await session.close();}
  // Reopen without a working native backend: upgraded directory/final disk view
  // must be usable without reparsing the whole application or clearing notes.
  session=await HeadlessProjectSession.open(path,{readOnly:true,workerPath:join(temporary,'absent-worker')});
  try{
   assert.equal(session.sourceUnits()[0]!.classes.flatMap(cls=>cls.methods).find(fn=>fn.entityKey===entityKey)!.memberKind,'getter');
   const restored=await session.getFinalSource({sourceUnitKey});assert.equal(restored.cacheStatus,'disk-hit');assert.equal(restored.view.text,text);
   const snapshot=session.annotations.snapshot();assert.equal(snapshot.revision,revision);assert.ok(snapshot.annotations.some(a=>a.value==='用户批注保留'));
   assert.deepEqual(await readdir(join(path,'runs')),runs);
  }finally{await session.close();}
 }finally{await rm(temporary,{recursive:true,force:true});}
});
