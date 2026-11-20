import assert from 'node:assert/strict';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {ReadableScopePlan,renderReadableSourceFile} from '../src/index.js';
import type{SourceFileSummary,SourceFunctionSummary}from'../src/source-project.js';
const fn=(id:string,kind:SourceFunctionSummary['memberKind']='anonymous'):SourceFunctionSummary=>({id,entityId:id,displayName:id,emittedName:'__ark_impl_'+id,status:'catalogued',reasons:[],blocks:null,operations:null,instructions:1,opaqueOperations:null,sourceFileId:'file',sourcePath:'file.js',symbolName:id,qualifiedName:id,memberKind:kind,sourceLine:null,className:null});
const make=fn('make','method'),ctor=fn('constructor','constructor'),child=fn('callback');
const file=(changes:Partial<SourceFileSummary>={}):SourceFileSummary=>({id:'file',path:'file.js',name:'file.js',moduleName:'Lfile;',pathEvidence:'module',imports:[],exports:[],classes:[{id:'class',name:'Example',constructorFunctionId:ctor.id,constructor:ctor,methods:[make],confidence:'exact',baseClass:null}],functions:[],internalFunctions:[child],functionCount:3,...changes});
const abi='__ark_env,__ark_funcObj,__ark_newTarget,__ark_thisValue';
const constructor=`function __ark_impl_constructor(${abi}){return __ark_thisValue;}\n`;
const helpers=`const __ark_hole=Symbol('hole');const __ark_definedLexical=(value)=>{if(value===__ark_hole)throw new ReferenceError('uninitialized');return value;};`;
const evaluate=(text:string)=>runInNewContext(helpers+'\n'+text+'\nExample',{}, {timeout:500});

test('this-capturing recursive arrows keep their private self binding and function identity',()=>{
 const raw=constructor+`function __ark_impl_make(${abi}){
 const capture0=__ark_thisValue;
 let tmp0=(function recur(arg0){
  if(arg0>0)return recur(arg0-1);
  return {value:capture0.value,self:recur,shadow:(function recur(){return 'shadow';})()};
 });
 const original=tmp0;tmp0=()=>99;return original;
 }`;
 const text=renderReadableSourceFile(file({internalFunctions:[],functionCount:2}),raw);
 assert.match(text,/=>/);assert.doesNotMatch(text,/function recur\(arg0\)/);
 const Example=evaluate(text),first=new Example(),second=new Example();first.value=7;second.value=11;
 const a=first.make(),b=second.make();
 const result=a.call({value:99},3);
 assert.equal(result.value,7);assert.equal(result.self,a);assert.equal(result.shadow,'shadow');
 assert.equal(a.name,'recur');assert.equal(b(2).value,11);assert.notEqual(a,b);
});

test('recursive arrow self bindings remain visible to default parameters',()=>{
 const raw=constructor+`function __ark_impl_make(${abi}){
 const capture0=__ark_thisValue;
 return (function recur(arg0=recur){return [capture0.value,arg0];});
 }`;
 const text=renderReadableSourceFile(file({internalFunctions:[],functionCount:2}),raw);
 const Example=evaluate(text),instance=new Example();instance.value=7;
 const callback=instance.make();
 assert.equal(callback()[0],7);assert.equal(callback()[1],callback);
 assert.equal(callback('explicit')[1],'explicit');
});

test('nested callbacks preserve per-invocation cells, mutations, this capture and shadowed arguments',()=>{
 const raw=constructor+`function __ark_impl_make(${abi},arg0){
 __ark_env=__ark_pushLexicalEnvironment(__ark_env,2);
 __ark_storeLexical(__ark_env,0,0,__ark_thisValue);
 __ark_storeLexical(__ark_env,0,1,arg0);
 const tmp0=__ark_createClosure("callback",__ark_env,"callback",1);
 __ark_storeLexical(__ark_env,0,1,arg0+1);
 return tmp0;
 }
function __ark_impl_callback(${abi},arg0){
 __ark_storeLexical(__ark_env,0,1,__ark_loadLexical(__ark_env,0,1)+1);
 return [__ark_loadLexical(__ark_env,0,0).name,__ark_loadLexical(__ark_env,0,1),arg0];}`;
 const plan=ReadableScopePlan.build(file(),raw);assert.equal(plan.functions.get('callback')?.parentEntityKey,'make');assert.equal(plan.functions.get('callback')?.placement,'nested');
 const spans=new Map<string,[number,number]>(),text=renderReadableSourceFile(file(),raw,new Map(),(key,start,end)=>spans.set(key,[start,end]));
 assert.doesNotMatch(text,/__ark_(?:loadLexical|storeLexical|pushLexicalEnvironment|createClosure)/);
 const Example=evaluate(text),first=new Example(),second=new Example();first.name='first';second.name='second';
 const a=first.make(4),b=second.make(20),c=first.make(30);assert.notEqual(a,b);assert.notEqual(a,c);
 assert.deepEqual(Array.from(a(9)),['first',6,9]);assert.deepEqual(Array.from(b(8)),['second',22,8]);assert.deepEqual(Array.from(a(7)),['first',7,7]);assert.deepEqual(Array.from(c(6)),['first',32,6]);
 assert.ok(spans.get('callback')![0]>spans.get('make')![0]);assert.ok(spans.get('callback')![1]<spans.get('make')![1]);
});

test('does not flatten multiple creation sites or conditional allocation environments',()=>{
 for(const body of [
  `__ark_env=__ark_pushLexicalEnvironment(__ark_env,1);__ark_storeLexical(__ark_env,0,0,arg0);return [__ark_createClosure("callback",__ark_env,"callback",0),__ark_createClosure("callback",__ark_env,"callback",0)];`,
  `if(arg0){__ark_env=__ark_pushLexicalEnvironment(__ark_env,1);}return __ark_createClosure("callback",__ark_env,"callback",0);`,
 ]){
  const raw=constructor+`function __ark_impl_make(${abi},arg0){${body}}
function __ark_impl_callback(${abi}){return __ark_loadLexical(__ark_env,0,0);}`;
  const plan=ReadableScopePlan.build(file(),raw),scope=plan.functions.get('callback')!;assert.equal(scope.placement,'independent');assert.ok(scope.reasons.length);
  assert.match(renderReadableSourceFile(file(),raw),/__ark_createClosure\("callback", __ark_env/);
 }
});

test('module constants retain slot identity without mistaking a log label for a class name',()=>{
 const init=fn('func_main_0','top-level'),f=file({functions:[init],functionCount:4});
 const raw=constructor+`function __ark_impl_func_main_0(${abi}){__ark_env=__ark_pushLexicalEnvironment(__ark_env,1);__ark_storeLexical(__ark_env,0,0,"LogLabel");__ark_createClass("constructor",__ark_env,"Example",0,null,[]);}
function __ark_impl_make(${abi},arg0){return __ark_definedLexical(__ark_loadLexical(__ark_env,0,0),"tag");}
function __ark_impl_callback(${abi}){return 3;}`;
 const text=renderReadableSourceFile(f,raw);assert.match(text,/class Example/);assert.doesNotMatch(text,/class LogLabel/);assert.match(text,/return "LogLabel"/);
 const changed=raw.replace('__ark_createClass("constructor"','__ark_storeLexical(__ark_env,0,0,"changed");__ark_createClass("constructor"');
 assert.match(renderReadableSourceFile(f,changed),/__ark_loadLexical/);
});

test('callbacks created before initialization retain lexical-hole exceptions',()=>{
 const raw=constructor+`function __ark_impl_make(${abi},arg0){__ark_env=__ark_pushLexicalEnvironment(__ark_env,1);const tmp0=__ark_createClosure("callback",__ark_env,"callback",0);if(arg0){tmp0();}__ark_storeLexical(__ark_env,0,0,8);return tmp0;}
function __ark_impl_callback(${abi}){return __ark_definedLexical(__ark_loadLexical(__ark_env,0,0),"value");}`;
 const Example=evaluate(renderReadableSourceFile(file(),raw));assert.throws(()=>new Example().make(true),error=>(error as Error).name==='ReferenceError');assert.equal(new Example().make(false)(),8);
});

test('nested allocation levels and independent dynamic this are preserved',()=>{
 const raw=constructor+`function __ark_impl_make(${abi},arg0){__ark_env=__ark_pushLexicalEnvironment(__ark_env,1);__ark_storeLexical(__ark_env,0,0,arg0);__ark_env=__ark_pushLexicalEnvironment(__ark_env,0);return __ark_createClosure("callback",__ark_env,"callback",0);}
function __ark_impl_callback(${abi}){return [__ark_thisValue.value,__ark_loadLexical(__ark_env,1,0)];}`;
 const Example=evaluate(renderReadableSourceFile(file(),raw)),callback=new Example().make(7);assert.deepEqual(Array.from(callback.call({value:9})),[9,7]);
});

test('escaping environments and direct eval retain the original environment',()=>{
 for(const escape of ['const alias=__ark_env;','returnUnknown({environment:__ark_env});','eval("__ark_env");']){
  const raw=constructor+`function __ark_impl_make(${abi},arg0){__ark_env=__ark_pushLexicalEnvironment(__ark_env,1);__ark_storeLexical(__ark_env,0,0,arg0);${escape}return __ark_createClosure("callback",__ark_env,"callback",0);}
function __ark_impl_callback(${abi}){return __ark_loadLexical(__ark_env,0,0);}`;
  const plan=ReadableScopePlan.build(file(),raw);assert.equal(plan.functions.get('callback')?.placement,'independent');
  assert.match(renderReadableSourceFile(file(),raw),/__ark_pushLexicalEnvironment/);
 }
});

test('shared frames fall back together when one callback cannot be nested',()=>{
 const other=fn('other'),f=file({internalFunctions:[child,other],functionCount:4});
 const raw=constructor+`function __ark_impl_make(${abi},arg0){__ark_env=__ark_pushLexicalEnvironment(__ark_env,1);__ark_storeLexical(__ark_env,0,0,arg0);return [__ark_createClosure("callback",__ark_env,"callback",0),__ark_createClosure("other",__ark_env,"other",0)];}
function __ark_impl_callback(${abi}){return __ark_loadLexical(__ark_env,0,0);}
function __ark_impl_other(${abi}){return [__ark_funcObj,__ark_loadLexical(__ark_env,0,0)];}`;
 const plan=ReadableScopePlan.build(f,raw);assert.equal(plan.functions.get('callback')?.placement,'independent');assert.equal(plan.functions.get('other')?.placement,'independent');
 const text=renderReadableSourceFile(f,raw);assert.match(text,/__ark_pushLexicalEnvironment/);assert.match(text,/__ark_storeLexical/);assert.doesNotMatch(text,/let capture\d/);
});

test('module aliases must be initialized before their store and must not mutate',()=>{
 const init=fn('func_main_0','top-level'),f=file({functions:[init],functionCount:4});
 for(const statements of ['__ark_storeLexical(__ark_env,0,0,label);const label="later";', 'let label=1;label++;__ark_storeLexical(__ark_env,0,0,label);','let label;if(__ark_thisValue){label="conditional";}__ark_storeLexical(__ark_env,0,0,label);']){
  const raw=constructor+`function __ark_impl_func_main_0(${abi}){__ark_env=__ark_pushLexicalEnvironment(__ark_env,1);${statements}__ark_createClass("constructor",__ark_env,"Example",0,null,[]);}
function __ark_impl_make(${abi}){return __ark_loadLexical(__ark_env,0,0);}`;
  assert.match(renderReadableSourceFile(f,raw),/__ark_loadLexical/);
 }
});

test('public class aliases come from module cells and never replace the original class name',()=>{
 const init=fn('func_main_0','top-level');
 const exports:SourceFileSummary['exports']=[{kind:'local',localCellIndex:0,exportedName:'PublicName',localName:'irrelevant',moduleRequest:null,resolvedModuleName:'Lfile;'},
  {kind:'local',localCellIndex:1,exportedName:'WrongAlias',localName:'Example',moduleRequest:null,resolvedModuleName:'Lfile;'},
  {kind:'local',localCellIndex:0,exportedName:'default',localName:'Example',moduleRequest:null,resolvedModuleName:'Lfile;'}];
 const f=file({functions:[init],exports,functionCount:4});
 const raw=constructor+`function __ark_impl_func_main_0(${abi}){const tmp0=__ark_createClass("constructor",__ark_env,"Example",0,null,[]);__ark_storeLocalModule("Lfile;",0,tmp0);}
function __ark_impl_make(${abi}){return "LogName";}`;
 let names:readonly import('@arkreverse/protocol').SourceClassNameEvidenceV1[]=[];
 const text=renderReadableSourceFile(f,raw,new Map(),undefined,undefined,undefined,undefined,facts=>{names=facts});
 assert.deepEqual(names,[{constructorEntityKey:'constructor',originalName:'Example',publicNames:['PublicName']}]);
 assert.match(text,/class Example/);assert.doesNotMatch(text,/class PublicName|class LogName/);assert.match(text,/公开导出名："PublicName"/);
 assert.match(text,/export \{ Example as PublicName \}/);
});

test('unused local allocation and its matching pop are removed together',()=>{
 const raw=constructor+`function __ark_impl_make(${abi}){__ark_env=__ark_pushLexicalEnvironment(__ark_env,0);__ark_env=__ark_popLexicalEnvironment(__ark_env);return 7;}`;
 const text=renderReadableSourceFile(file({internalFunctions:[],functionCount:2}),raw);assert.doesNotMatch(text,/__ark_(?:push|pop)LexicalEnvironment/);assert.equal(new (evaluate(text))().make(),7);
});

test('neutral capture bindings do not shadow user rename overlays',()=>{
 const raw=constructor+`function __ark_impl_make(${abi},arg0){__ark_env=__ark_pushLexicalEnvironment(__ark_env,1);__ark_storeLexical(__ark_env,0,0,arg0);return __ark_createClosure("callback",__ark_env,"callback",0);}
function __ark_impl_callback(${abi}){return __ark_loadLexical(__ark_env,0,0);}`;
 const text=renderReadableSourceFile(file(),raw,new Map([['constructor','capture0']]));assert.match(text,/class capture0/);assert.doesNotMatch(text,/let capture0\b/);
 const Example=runInNewContext(helpers+'\n'+text+'\ncapture0');assert.equal(new Example().make(12)(),12);
});

test('observed function reflection and construction keep closure runtime metadata',()=>{
 for(const use of ['return tmp0.name;','const alias=tmp0;return alias.length;','return new tmp0();','return Object.getOwnPropertyDescriptor(tmp0,"prototype");']){
  const raw=constructor+`function __ark_impl_make(${abi}){const tmp0=__ark_createClosure("callback",__ark_env,"#*#callback",0);${use}}
function __ark_impl_callback(${abi}){return 1;}`;
  const plan=ReadableScopePlan.build(file(),raw);assert.equal(plan.functions.get('callback')?.placement,'independent');assert.match(renderReadableSourceFile(file(),raw),/__ark_createClosure\("callback"/);
 }
});

test('balanced branch environments retain branch-local cell identity and repeated invocation independence',()=>{
 const raw=constructor+`function __ark_impl_make(${abi},arg0){
 if(arg0){__ark_env=__ark_pushLexicalEnvironment(__ark_env,1);__ark_storeLexical(__ark_env,0,0,arg0);return __ark_createClosure("callback",__ark_env,"callback",1);}
 return null;
 }
 function __ark_impl_callback(${abi},arg0){__ark_storeLexical(__ark_env,0,0,__ark_loadLexical(__ark_env,0,0)+arg0);return __ark_loadLexical(__ark_env,0,0);}`;
 const scope=ReadableScopePlan.build(file(),raw);assert.equal(scope.functions.get('callback')?.placement,'nested');
 const text=renderReadableSourceFile(file(),raw);assert.doesNotMatch(text,/__ark_(?:createClosure|loadLexical|storeLexical|pushLexicalEnvironment)/);
 const Example=evaluate(text),object=new Example();assert.equal(object.make(0),null);
 const first=object.make(5),second=object.make(10);assert.notEqual(first,second);assert.equal(first(2),7);assert.equal(second(3),13);assert.equal(first(1),8);
});

test('matching branch push/pop joins recover the common outer frame and retain lexical holes',()=>{
 const raw=constructor+`function __ark_impl_make(${abi},arg0){
 __ark_env=__ark_pushLexicalEnvironment(__ark_env,1);__ark_storeLexical(__ark_env,0,0,7);
 if(arg0){__ark_env=__ark_pushLexicalEnvironment(__ark_env,1);__ark_storeLexical(__ark_env,0,0,99);__ark_env=__ark_popLexicalEnvironment(__ark_env);}
 return __ark_createClosure("callback",__ark_env,"callback",0);
 }function __ark_impl_callback(${abi}){return __ark_loadLexical(__ark_env,0,0);}`;
 const text=renderReadableSourceFile(file(),raw);assert.doesNotMatch(text,/__ark_(?:pushLexicalEnvironment|popLexicalEnvironment|loadLexical|createClosure)/);
 const Example=evaluate(text);assert.equal(new Example().make(true)(),7);assert.equal(new Example().make(false)(),7);
});

test('repeated loop allocations, incompatible joins and exceptional environment changes retain the runtime',()=>{
 for(const prefix of [
 `while(arg0--){__ark_env=__ark_pushLexicalEnvironment(__ark_env,1);}`,
 `if(arg0){__ark_env=__ark_pushLexicalEnvironment(__ark_env,1);}else{__ark_env=__ark_pushLexicalEnvironment(__ark_env,1);}`,
 `if(arg0){__ark_env=__ark_pushLexicalEnvironment(__ark_env,1);}else{return null;}`,
 `try{__ark_env=__ark_pushLexicalEnvironment(__ark_env,1);}catch(e){}`,
 ]){
 const raw=constructor+`function __ark_impl_make(${abi},arg0){${prefix}return __ark_createClosure("callback",__ark_env,"callback",0);}
 function __ark_impl_callback(${abi}){return __ark_loadLexical(__ark_env,0,0);}`;
 assert.equal(ReadableScopePlan.build(file(),raw).functions.get('callback')?.placement,'independent');
 assert.match(renderReadableSourceFile(file(),raw),/__ark_createClosure/);
 }
});
