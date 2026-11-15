import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import * as ts from 'typescript';
import { createImportReadRuntimeHelper } from '@arkreverse/printer';
import { renderReadableSource, type SourceFileSummary, type SourceFunctionSummary } from '@arkreverse/source';

test('readable production helper preserves lazy flags, guard names and catch-visible initialization',()=>{
 const summary:SourceFunctionSummary={id:'d5-import',entityId:'1',displayName:'probe',emittedName:'impl',status:'catalogued',
  reasons:[],blocks:null,operations:null,instructions:1,opaqueOperations:null,sourceFileId:'probe',sourcePath:'probe.js',
  symbolName:'probe',qualifiedName:'probe',memberKind:'top-level',sourceLine:null,className:null};
 const file:SourceFileSummary={id:'probe',path:'probe.js',name:'probe.js',moduleName:'Lprobe;',pathEvidence:'module',
  imports:[],exports:[],classes:[],functions:[summary],internalFunctions:[],functionCount:1};
 const helper=ts.createPrinter().printNode(ts.EmitHint.Unspecified,createImportReadRuntimeHelper(),ts.createSourceFile('helper.js','',ts.ScriptTarget.Latest));
 for(const lazy of[false,true])for(const template of[
  `let tmp0;tmp0=__ark_readImport(arg0,LAZY);__ark_definedLexical(tmp0,"value");return tmp0.value;`,
  `let tmp0;try{tmp0=__ark_readImport(arg0,LAZY);__ark_definedLexical(tmp0,"value");return tmp0.value;}catch(error){return tmp0;}`,
  `let tmp0;let __ark_catchRoute;try{tmp0=__ark_readImport(arg0,LAZY);__ark_catchRoute=1;__ark_definedLexical(tmp0,"value");return tmp0.value;}catch(error){return __ark_catchRoute;}`,
  `return __ark_definedLexical(__ark_readImport(arg0,LAZY),"value").value;`,
 ]){
  const body='{'+template.replaceAll('LAZY',String(lazy))+'}',runtime=`function impl(__ark_env,__ark_funcObj,__ark_newTarget,__ark_thisValue,arg0)${body}`;
  const readable=renderReadableSource(file,runtime);
  assert.equal(readable.metrics.optimizationBudgetHits,0);
  for(const mode of['object','hole','load-error']){
   const execute=(source:string,name:string,abi:boolean)=>{
    const log:unknown[]=[],hole=Symbol('hole'),value=mode==='hole'?hole:{value:7},marker={};
    const context={__ark_loadExternalModule:(owner:unknown,slot:unknown,flag:unknown)=>{log.push([owner,slot,flag]);if(mode==='load-error')throw marker;return value;},
     __ark_definedLexical:(input:unknown,label:unknown)=>{log.push(['check',label]);if(input===hole)throw new ReferenceError(String(label));return input;}};
    const fn=runInNewContext(helper+'\n'+source+'\n'+name,context,{timeout:500});let result:unknown;
    try{const binding={owner:'owner',slot:3};result=abi?fn(null,null,null,null,binding):fn(binding);if(result===hole)result='hole';}
    catch(error){result=error===marker?'load-error':(error as Error).name+':'+(error as Error).message;}
    return{log,result};
   };
   assert.deepEqual(execute(readable.text,'probe',false),execute(runtime,'impl',true),lazy+':'+mode+':'+template);
  }
 }
});
