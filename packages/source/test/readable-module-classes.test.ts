import assert from 'node:assert/strict';
import test from 'node:test';
import * as ts from 'typescript';
import {renderReadableSource,type SourceFileSummary,type SourceFunctionSummary} from '../src/index.js';
import {readableLocalClassBases} from '../src/readable-module-classes.js';
const fn=(id:string,kind:SourceFunctionSummary['memberKind']):SourceFunctionSummary=>({id,entityId:id,displayName:id,emittedName:'__ark_impl_'+id,status:'catalogued',reasons:[],blocks:null,operations:null,instructions:1,opaqueOperations:null,sourceFileId:'file',sourcePath:'file.js',symbolName:id==='entry'?'匿名函数 1':id,qualifiedName:id,memberKind:kind,sourceLine:null,className:null});
const parent=fn('parent','constructor'),child=fn('child','constructor'),entry=fn('entry','anonymous');
const file:SourceFileSummary={id:'file',path:'file.js',name:'file.js',moduleName:'Lfile;',pathEvidence:'module',imports:[],exports:[],classes:[
 {id:'child-class',name:'Child',constructorFunctionId:'child',constructor:child,methods:[],confidence:'exact',baseClass:{kind:'unknown',displayName:null,targetClassId:null,targetFunctionId:null,certainty:'unresolved',evidenceOperationId:'entry@pc:9'}},
 {id:'parent-class',name:'Parent',constructorFunctionId:'parent',constructor:parent,methods:[],confidence:'exact',baseClass:null},
],functions:[],internalFunctions:[entry],functionCount:3};
const abi='__ark_env,__ark_funcObj,__ark_newTarget,__ark_thisValue';
const init=`const parent=__ark_createClass("parent",__ark_env,"Parent",0,__ark_hole,[]);__ark_storeLocalModule("Lfile;",1,parent);const alias=__ark_loadLocalModule("Lfile;",1);__ark_definedLexical(alias,"Parent");const child=__ark_createClass("child",__ark_env,"Child",0,alias,[]);__ark_storeLocalModule("Lfile;",0,child);`;
const runtime=(body=init)=>`function __ark_impl_parent(${abi}){return __ark_thisValue;}function __ark_impl_child(${abi}){return __ark_thisValue;}function __ark_impl_entry(${abi}){${body}}__ark_entryFunctions["entry"]=__ark_createClosure("entry",null,"func_main_0",0);`;
const bases=(body:string)=>readableLocalClassBases(file,ts.createSourceFile('runtime.js',runtime(body),ts.ScriptTarget.ES2022,true,ts.ScriptKind.JS));
test('M3 local module cells recover evidenced parent identity, initialization order, entry name, renames and entity ranges',()=>{
 assert.equal(bases(init).get('child'),'parent');
 const result=renderReadableSource(file,runtime(),new Map([['parent','RenamedParent']]));
 assert.match(result.text,/class Child extends RenamedParent/);assert.match(result.text,/function func_main_0\(/);
 assert.ok(result.text.indexOf('class RenamedParent')<result.text.indexOf('class Child'));
 assert.equal(result.functionRanges.size,3);assert.equal(result.classRanges.size,2);assert.deepEqual(result.warnings,[]);
 assert.equal(file.classes[0]!.baseClass!.kind,'unknown'); // view evidence never overwrites the input catalog
});
test('M3 uncertain module writes, early reads, unknown calls, conditional initialization and repeated class creation are not guessed',()=>{
 for(const body of [
  init.replace('const alias=', '__ark_storeLocalModule("Lfile;",1,parent);const alias='),
  init.replace('const alias=', 'mutate();const alias='),
  init.replace('const alias=', 'const values=[mutate()];const alias='),
  init.replace('__ark_storeLocalModule("Lfile;",1,parent);','if(flag){__ark_storeLocalModule("Lfile;",1,parent);}'),
  init.replace('const parent=', 'const again=__ark_createClass("parent",__ark_env,"Parent",0,__ark_hole,[]);const parent='),
  init.replace('__ark_storeLocalModule("Lfile;",1,parent);',''),
 ]) assert.equal(bases(body).has('child'),false,body);
 const noRegistration=runtime().replace('__ark_entryFunctions["entry"]=__ark_createClosure("entry",null,"func_main_0",0);','');
 assert.doesNotMatch(renderReadableSource(file,noRegistration).text,/Child extends Parent|function func_main_0/);
});
