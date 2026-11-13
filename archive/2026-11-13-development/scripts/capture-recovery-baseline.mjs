#!/usr/bin/env node
// Bounded, reproducible source-unit panel; never imports a large application again.
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { HeadlessProjectSession, recoveryGapReport } from '../packages/application/dist/src/index.js';
const options = new Map();
for (let i=2;i<process.argv.length;i+=2) {
  if (!['--panel','--out','--worker','--wallet','--browser'].includes(process.argv[i]) || !process.argv[i+1])
    throw new Error('usage: capture-recovery-baseline.mjs --panel FILE --out FILE --wallet PROJECT --browser PROJECT [--worker FILE]');
  options.set(process.argv[i],process.argv[i+1]);
}
for (const flag of ['--panel','--out','--wallet','--browser']) if (!options.has(flag)) throw new Error(`${flag} required`);
const hash = text => createHash('sha256').update(text).digest('hex');
const panelPath=resolve(options.get('--panel')), outPath=resolve(options.get('--out'));
const workerPath=resolve(options.get('--worker')??'build/release/native/arkr-raw-inspect');
let panel;
try { panel=JSON.parse(await readFile(panelPath,'utf8')); } catch(e) { if(e.code!=='ENOENT')throw e; }
const selecting=panel===undefined;
if(selecting)panel={schemaVersion:1,seed:'arkreverse-0.2.2-m0-v1',applications:[]};
const report={schemaVersion:1,kind:'bounded-recovery-baseline',capturedAt:new Date().toISOString(),panelSha256:null,
  notes:['Legacy prepared projects are reused read-only; no reimport or full export.',
    'Counts describe this frozen panel only. Text metrics are heuristics, not semantic verification.',
    'Blocker candidates are selected before recovery; only actual diagnostics establish blockers.'],applications:[]};
const entries={wallet:['phone/src/main/ets/Ability/MainAbility.ts','phone/src/main/ets/Application/MyAbilityStage.ts',
  'phone/src/main/ets/Ability/BackupAbility.ts','phone/src/main/ets/Ability/PushMessageAbility.ts'],
 browser:['entry/src/main/ets/abilities/LazyMainAbilityWrapper.ts','entry/src/main/ets/abilities/MainAbility.ts',
  'entry/src/main/ets/application/AbilityStage.ts','entry/src/main/ets/application/BrowserStage.ts']};
for(const label of ['wallet','browser']) {
 const session=await HeadlessProjectSession.open(resolve(options.get('--'+label)),{readOnly:true,workerPath});
 try {
  const units=session.sourceUnits();
  const count=u=>[...u.functions,...u.internalFunctions,...u.classes.flatMap(c=>[c.constructor,...c.methods])]
    .reduce((sum,f)=>sum+f.instructionCount,0);
  let selection=panel.applications.find(a=>a.label===label);
  if(selecting){
   const picked=entries[label].map(path=>{const u=units.find(u=>u.logicalPath===path);if(!u)throw new Error(`Missing ${path}`);return {sourceUnitKey:u.sourceUnitKey,logicalPath:path,group:'entry'};});
   const eligible=units.filter(u=>u.functionCount>=4&&u.functionCount<=80&&count(u)<=6000&&!picked.some(x=>x.sourceUnitKey===u.sourceUnitKey));
   const blockers=eligible.filter(u=>u.logicalPath.startsWith(label==='wallet'?'phone/':'entry/')).sort((a,b)=>count(b)-count(a)||a.logicalPath.localeCompare(b.logicalPath)).slice(0,4);
   picked.push(...blockers.map(u=>({sourceUnitKey:u.sourceUnitKey,logicalPath:u.logicalPath,group:'blocker-candidate'})));
   const prefixes=new Set();
   for(const u of [...eligible].sort((a,b)=>hash(panel.seed+a.logicalPath).localeCompare(hash(panel.seed+b.logicalPath)))) {
    const prefix=u.logicalPath.split('/').slice(0,u.logicalPath.startsWith('@')?2:1).join('/');
    if(prefixes.has(prefix)||picked.some(x=>x.sourceUnitKey===u.sourceUnitKey))continue;
    prefixes.add(prefix);picked.push({sourceUnitKey:u.sourceUnitKey,logicalPath:u.logicalPath,group:'seeded-cross-module'});
    if(picked.length===12)break;
   }
   if(picked.length!==12)throw new Error('Incomplete panel');
   selection={label,totalUnits:units.length,units:picked};panel.applications.push(selection);
  }
  const views=[], records=[];
  for(const selected of selection.units){
   if(!units.some(u=>u.sourceUnitKey===selected.sourceUnitKey&&u.logicalPath===selected.logicalPath))throw new Error(`Panel input mismatch ${selected.logicalPath}`);
   process.stderr.write(`${label}: ${selected.logicalPath}\n`);
   const started=performance.now();const {view}=await session.getSource({sourceUnitKey:selected.sourceUnitKey});views.push(view);
   records.push({...selected,sourceId:view.sourceId,identity:view.identity,elapsedMs:Math.round(performance.now()-started),coverage:view.coverage,
    functions:view.functions.map(f=>{const text=f.bodyRange?view.text.slice(f.bodyRange.start,f.bodyRange.end):'';return {
     entityKey:f.entityKey,displayName:f.displayName,state:f.state,textSha256:hash(text),
     diagnostics:f.diagnostics.map(d=>({category:d.category,code:d.code,message:d.message})),
     metrics:{characters:text.length,temporaryDeclarations:(text.match(/\b(?:let|const)\s+(?:tmp|phi)\d+\b/g)??[]).length,
      helpers:(text.match(/\b__ark_[\w]+\s*\(/g)??[]).length,ifs:(text.match(/\bif\s*\(/g)??[]).length},
     ...(f.state==='generated'?{excerpt:text.slice(0,1800),excerptTruncated:text.length>1800}:{})};})});
  }
  const gap=recoveryGapReport(views,units.length);
  report.applications.push({label,summary:session.summary,recoveryEvidence:session.recoveryEvidence(),units:records,gaps:gap});
 } finally {await session.close();}
}
if(selecting){
 const generated=report.applications.flatMap(a=>a.units.flatMap(u=>u.functions.filter(f=>f.state==='generated').map(f=>({label:a.label,sourceUnitKey:u.sourceUnitKey,entityKey:f.entityKey,
  feature:/while|for\s*\(/.test(f.excerpt)?'loop':/try\s*\{|catch\s*\(/.test(f.excerpt)?'exception':/__ark_(?:loadLexical|createClosure)/.test(f.excerpt)?'closure':f.metrics.helpers?'helper':f.metrics.ifs?'condition':'forwarding',
  score:f.metrics.temporaryDeclarations+f.metrics.helpers+f.metrics.ifs}))));
 const chosen=[];
 for(const feature of ['loop','exception','closure','helper','condition','forwarding'])chosen.push(...generated.filter(f=>f.feature===feature).sort((a,b)=>b.score-a.score||a.entityKey.localeCompare(b.entityKey)).slice(0,3));
 for(const f of generated.sort((a,b)=>hash(panel.seed+a.entityKey).localeCompare(hash(panel.seed+b.entityKey)))){if(chosen.length>=20)break;if(!chosen.some(x=>x.entityKey===f.entityKey))chosen.push(f);}
 panel.readabilityFunctions=chosen.slice(0,20);
 await mkdir(dirname(panelPath),{recursive:true});await writeFile(panelPath,JSON.stringify(panel,null,2)+'\n');
}
report.panelSha256=hash(await readFile(panelPath));
for(const a of report.applications)for(const u of a.units)for(const f of u.functions)
 if(!panel.readabilityFunctions.some(x=>x.entityKey===f.entityKey))delete f.excerpt,delete f.excerptTruncated;
await mkdir(dirname(outPath),{recursive:true});await writeFile(outPath,JSON.stringify(report,null,2)+'\n');
console.log(report.applications.map(a=>({label:a.label,...a.gaps.coverage,top:a.gaps.topThree.map(x=>({id:x.id,functions:x.affectedFunctions}))})));
