import assert from 'node:assert/strict';
import test from 'node:test';
import {planReadableModule,rewriteReadableModuleBody} from '../src/readable-module.js';
import type {SourceFileSummary,SourceFunctionSummary} from '../src/source-project.js';
const key='sha256:'+'a'.repeat(64);
const fn:SourceFunctionSummary={id:key,entityId:'1',displayName:'value',emittedName:'__ark_impl_1',status:'catalogued',reasons:[],blocks:null,operations:null,instructions:1,opaqueOperations:null,sourceFileId:'f',sourcePath:'f.js',symbolName:'value',qualifiedName:'value',memberKind:'top-level',sourceLine:null,className:null};
const file=(changes:Partial<SourceFileSummary>={}):SourceFileSummary=>({id:'f',path:'f.js',name:'f.js',moduleName:'Lowner;',pathEvidence:'module',imports:[],exports:[],classes:[],functions:[fn],internalFunctions:[],functionCount:1,...changes});
const runtime=`function __ark_impl_1(__ark_env,__ark_funcObj,__ark_newTarget,__ark_thisValue,arg0){ return arg0; }
 function __ark_impl_2(){const tmp1=__ark_createClosure(${JSON.stringify(key)},null,'value',1);__ark_storeLocalModule('Lowner;',0,tmp1);}`;

test('M3 module kinds, slot identity, ordering and aliases are restored without arrow comments',()=>{
 const f=file({moduleRequests:['./setup','./default','./named','./namespace','./forward','./star'],
  imports:[{kind:'regular',recordIndex:0,localName:'Default',importedName:'default',moduleRequest:'./default',resolvedModuleName:null},
   {kind:'regular',recordIndex:1,localName:'localItem',importedName:'item',moduleRequest:'./named',resolvedModuleName:null},
   {kind:'namespace',recordIndex:0,localName:'ns',importedName:'*',moduleRequest:'./namespace',resolvedModuleName:null}],
  exports:[{kind:'local',recordIndex:0,localCellIndex:0,exportedName:'default',localName:'sameAsWrongName',moduleRequest:null,resolvedModuleName:'Lowner;'},
   {kind:'indirect',recordIndex:0,exportedName:'renamed',localName:null,importedName:'original',moduleRequest:'./forward',resolvedModuleName:null},
   {kind:'star',recordIndex:0,exportedName:'*',localName:null,importedName:'*',moduleRequest:'./star',resolvedModuleName:null}]});
 const plan=planReadableModule(f,runtime,new Map([[key,'userRenamed']]));
 assert.deepEqual(plan.header,[`import "./setup";`,`import Default from "./default";`,`import { item as localItem } from "./named";`,`import * as ns from "./namespace";`,`export { original as renamed } from "./forward";`,`export * from "./star";`]);
 assert.deepEqual(plan.footer,[`export { userRenamed as default };`]);
 const body=`{ return [__ark_definedLexical(__ark_loadExternalModule('Lowner;',1,false),'item'),__ark_getModuleNamespace('Lowner;','./namespace'),__ark_loadLocalModule('Lowner;',0)]; }`;
 assert.equal(rewriteReadableModuleBody(body,plan),'{\n    return [localItem, ns, userRenamed];\n}');
});

test('M3 imports avoid declaration/argument collisions and missing exports stay diagnostic',()=>{
 const f=file({imports:[{kind:'regular',recordIndex:0,localName:'arg0',importedName:'value',moduleRequest:'./dep',resolvedModuleName:null}],
  exports:[{kind:'local',recordIndex:0,localCellIndex:9,exportedName:'missing',localName:'value',moduleRequest:null,resolvedModuleName:'Lowner;'},
   {kind:'indirect',recordIndex:0,exportedName:'unknownOriginal',localName:null,moduleRequest:'./dep',resolvedModuleName:null}]});
 const plan=planReadableModule(f,runtime,new Map([[key,'value']]));assert.equal(plan.externalSlots.get(0),'arg0_2');
 assert.deepEqual(plan.footer,[]);assert.match(plan.header.join('\n'),/尚无身份明确/);assert.match(plan.header.join('\n'),/原始名称证据不足/);
 assert.equal(rewriteReadableModuleBody("{ return [arg0, __ark_loadExternalModule('Lowner;',0,false)]; }",plan),'{\n    return [arg0, arg0_2];\n}');
 const written=runtime+`function __ark_impl_3(){__ark_storeLocalModule('Lowner;',0,7);}`;
 assert.deepEqual(planReadableModule(file({exports:[{kind:'local',localCellIndex:0,exportedName:'value',localName:'value',moduleRequest:null,resolvedModuleName:'Lowner;'}]}),written,new Map([[key,'value']])).footer,[]);
});

test('M3 lazy loading and legacy unknown namespaces are not silently changed to eager imports',()=>{
 const f=file({moduleRequests:['./lazy'],imports:[{kind:'regular',recordIndex:0,localName:'Lazy',importedName:'default',moduleRequest:'./lazy',resolvedModuleName:null}]});
 const plan=planReadableModule(f,runtime+`function __ark_impl_3(){return __ark_loadExternalModule('Lowner;',0,true);}`,new Map());
 assert.doesNotMatch(plan.header.join('\n'),/^import/m);assert.match(plan.header.join('\n'),/延迟导入/);
 assert.equal(rewriteReadableModuleBody("{ return __ark_loadExternalModule('Lowner;',0,true); }",plan),"{ return __ark_loadExternalModule('Lowner;',0,true); }");
});
