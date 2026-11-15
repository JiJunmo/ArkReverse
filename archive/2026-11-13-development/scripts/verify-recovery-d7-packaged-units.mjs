import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
const hash=x=>createHash('sha256').update(x).digest('hex'),json=async p=>JSON.parse(await readFile(p,'utf8'));
if(process.argv[2]==='--child')await child(JSON.parse(process.argv[3]));
else{
 const[appArg='packages/desktop/out/recovery-d67/ArkReverse-darwin-arm64/ArkReverse.app',reportArg='reports/recovery-d7-packaged-units.json']=process.argv.slice(2);
 const temporary=await mkdtemp(join(tmpdir(),'arkreverse-d7-packaged-'));
 try{
  const app=resolve(appArg),runtime=join(app,'Contents/Resources/analysis-runtime'),panel=await json('reports/recovery-d6-panel.json');
  const records=panel.records.map(r=>({label:r.label,input:resolve('reports/recovery-d6',r.label+'.input.json'),abc:resolve('reports/core-bindings-inputs',r.label==='filemanager'?'filemanager.abc':r.label.startsWith('wallet-')?'wallet.abc':'browser.abc')}));
  const integrity=[];
  const packages=await readdir(join(runtime,'packages'));
  const walk=async(base,relative='')=>{for(const entry of await readdir(join(base,relative),{withFileTypes:true})){
   const rel=join(relative,entry.name);if(entry.isDirectory())await walk(base,rel);else if(entry.name.endsWith('.js')){
    const expected=hash(await readFile(join(base,rel)));const name=(await json(join(base,'../../package.json'))).name;
    for(const bundle of[join(runtime,base),join(runtime,'node_modules',name,'dist/src')]){
     assert.equal(hash(await readFile(join(bundle,rel))),expected,join(bundle,rel));}
    integrity.push({path:join(base,rel),sha256:expected});
   }
  }};
  for(const name of packages)await walk('packages/'+name+'/dist/src');
  const env={...process.env,PATH:'/usr/bin:/bin',ELECTRON_RUN_AS_NODE:'1'};
  for(const key of Object.keys(env))if(key.startsWith('ARKREVERSE_'))delete env[key];
  const childReport=join(temporary,'child.json');
  await promisify(execFile)(join(app,'Contents/MacOS/ArkReverse'),[resolve('scripts/verify-recovery-d7-packaged-units.mjs'),'--child',JSON.stringify({runtime,temporary,records,childReport})],
   {cwd:temporary,env,timeout:120000,maxBuffer:1024*1024});
  const record=await json(childReport);assert.equal(record.ok,true);
  await writeFile(reportArg,JSON.stringify({...record,app,integrity,sourceIntegrityFiles:integrity.length,
   limits:['Same development Mac; real application business functions are never executed.','Only selected seven units generated, no whole-application import/export.']},null,2)+'\n');
  console.log(JSON.stringify({ok:true,units:record.records.length,functions:record.records.reduce((n,r)=>n+r.functions,0),sourceIntegrityFiles:integrity.length,report:reportArg}));
 }finally{await rm(temporary,{recursive:true,force:true});}
}
async function child({runtime,temporary,records,childReport}){
 const imported=path=>import(pathToFileURL(join(runtime,path)).href);
 const paths=await imported('desktop/shared/runtime-paths.js');paths.configureAnalysisRuntime(paths.runtimePaths(runtime));
 const app=await imported('node_modules/@arkreverse/application/dist/src/index.js');
 const abc=await imported('node_modules/@arkreverse/abckit/dist/src/index.js');
 const storage=await imported('node_modules/@arkreverse/storage/dist/src/index.js');
 const profiles=await abc.loadBackendProfiles(),result=[];
 for(const record of records){
  const input=await json(record.input),version=(await abc.readAbcHeader(record.abc)).versionText;
  const profile=profiles.find(p=>p.compatibility.analysisPolicy.abcVersions.includes(version));assert.ok(profile);
  const cacheRoot=join(temporary,record.label),cache=new storage.CodeCacheStore(cacheRoot);await cache.initialize();
  const core=new app.DecompilerCodeCacheService(cache),views=new app.SourceViewService(cache,core);
  const identity={sourceMode:'readable-js',baselineKey:'baseline:v1:sha256:'+hash(record.label),packageContextHash:input.catalog.catalogId,coreBuildId:'d7-packaged-cold',
   semanticsBuildId:profile.manifest.components.semantics.sha256,recoveryRulesBuildId:profile.manifest.components.recoveryRules.sha256,
   passConfigHash:'sha256:'+hash('semantic'),printerBuildId:'d7-packaged'};
  const request={abcPath:record.abc,catalog:input.catalog,sourceUnitKey:input.unit.sourceUnitKey,recoveryContext:input.context,
   workerPath:join(runtime,'native/bin/arkr-raw-inspect'),cacheIdentity:identity,outputMode:'readable-js'};
  const cold=await core.getSource(request);assert.equal(cold.cacheStatus,'generated');assert.equal(cold.result.text,input.readable.text,record.label+': bundled cold output');
  const warm=await core.getSource(request);assert.equal(warm.cacheStatus,'memory-hit');assert.equal(warm.result.text,cold.result.text);
  const final=await views.getFinalSource({...request,mode:'readable-js'});assert.equal(final.view.text,input.readable.text);
  const restored=new app.SourceViewService(new storage.CodeCacheStore(cacheRoot));
  const disk=await restored.getFinalSource({...request,mode:'readable-js',workerPath:join(temporary,'absent-native')});
  assert.equal(disk.cacheStatus,'disk-hit');assert.equal(disk.view.text,final.view.text);
  const low=await core.getSource({...request,outputMode:'low-level-js'});assert.equal(low.result.text,input.low.text,record.label+': bundled low/PC output');
  assert.deepEqual(low.result.functions.map(f=>f.representedOperationIds),input.low.functions.map(f=>f.representedOperationIds));
  result.push({label:record.label,sourceSha256:hash(cold.result.text),lowSha256:hash(low.result.text),functions:cold.result.functions.length,
   cacheChecks:['generated','memory-hit','final-disk-hit-without-native'],lowOperationCoverageIdentical:true,profileBuildId:profile.manifest.buildId});
 }
 await writeFile(childReport,JSON.stringify({ok:true,kind:'recovery-d7-packaged-units',node:process.versions.node,version:'0.3.1',records:result},null,2));
}
