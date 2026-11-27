import assert from "node:assert/strict";
import test from "node:test";
import * as ts from 'typescript';
import { runInNewContext } from 'node:vm';
import { buildSourceProjectTree, renderReadableSource, renderReadableSourceFile, type FunctionSummary,
  type RecoveryContextInput } from "../src/index.js";

test("carries exact class inheritance from recovery evidence into the source tree and readable source", () => {
  const functions = [summary("base", "1", "#~@0=#Base"), summary("child", "2", "#~@1=#Child"),
    summary("owner", "3", "#*#main")];
  const classSite = (operationId: string) => ({ ownerRawEntityKey: "owner", operationId,
    kind: "class-constructor" as const });
  const context: RecoveryContextInput = { functions: [
    { rawEntityKey: "base", entityId: "1", functionId: "base", moduleName: "L&demo/classes&;",
      name: "#~@0=#Base", role: "method", definitionSites: [{ ...classSite("owner@pc:1:op"),
        baseClass: { kind: "none", name: null, rawFunctionEntityKey: null, valueId: "hole",
          operationId: "hole-op", certainty: "exact" } }] },
    { rawEntityKey: "child", entityId: "2", functionId: "child", moduleName: "L&demo/classes&;",
      name: "#~@1=#Child", role: "method", definitionSites: [{ ...classSite("owner@pc:2:op"),
        baseClass: { kind: "class", name: "Base", rawFunctionEntityKey: "base", valueId: "base-value",
          operationId: "owner@pc:1:op", certainty: "exact" } }] },
    { rawEntityKey: "owner", entityId: "3", functionId: "owner", moduleName: "L&demo/classes&;",
      name: "#*#main", role: "top-level", definitionSites: [] },
  ], classBuffers: [{ rawEntityKey: "empty", status: "decoded", methods: [] }], modules: [] };
  const debug = functions.map((fn) => ({ functionKey: fn.id, sourceFile: "entry|demo|1.0.0|classes.ts",
    lineStart: Number(fn.entityId) }));
  const tree = buildSourceProjectTree({ functions, debug, context });
  const file = tree.files[0]!;
  const child = file.classes.find((item) => item.name === "Child")!;
  assert.deepEqual(child.baseClass, { kind: "class", displayName: "Base", targetClassId: "source-class:base",
    targetFunctionId: "base", certainty: "exact", evidenceOperationId: "owner@pc:1:op" });

  const runtime = [
    "function __ark_impl_1(__ark_env, __ark_funcObj, __ark_newTarget, __ark_thisValue) { return __ark_thisValue; }",
    "function __ark_impl_2(__ark_env, __ark_funcObj, __ark_newTarget, __ark_thisValue) { return __ark_thisValue; }",
    "function __ark_impl_3(__ark_env, __ark_funcObj, __ark_newTarget, __ark_thisValue) { return; }",
  ].join("\n");
  const source = renderReadableSourceFile(file, runtime);
  assert.match(source, /class Base \{/);
  assert.match(source, /class Child extends Base \{/);
});

test("prints a compiler-recorded external base name without inventing an entity link", () => {
  const constructor = sourceFunction("ability", "10", "Ability");
  const file = { id: "source-file:Ability.js", path: "Ability.js", name: "Ability.js", moduleName: "L&Ability&;",
    pathEvidence: "module" as const, imports: [], exports: [], classes: [{ id: "source-class:ability", name: "Ability",
      constructorFunctionId: constructor.id, constructor, methods: [], confidence: "recovered" as const,
      baseClass: { kind: "named" as const, displayName: "UIAbility", targetClassId: null,
        targetFunctionId: null, certainty: "candidate" as const, evidenceOperationId: "op" } }],
    functions: [], internalFunctions: [], functionCount: 1 };
  const runtime = "function __ark_impl_10(__ark_env, __ark_funcObj, __ark_newTarget, __ark_thisValue) { return __ark_thisValue; }";
  const source = renderReadableSourceFile(file, runtime);
  assert.match(source, /父类名来自字节码/);
  assert.match(source, /class Ability extends UIAbility \{/);
});

test('typed creation facts restore inheritance and uninitialized this when legacy summaries omit the base', () => {
  const base=sourceFunction('base','11','Base'),child=sourceFunction('child','12','Child');
  const file={id:'file',path:'demo.js',name:'demo.js',moduleName:'demo',pathEvidence:'module' as const,
    imports:[],exports:[],functions:[],internalFunctions:[],functionCount:2,
    classes:[base,child].map(constructor=>({id:constructor.id,name:constructor.className!,constructorFunctionId:constructor.id,
      constructor,methods:[],confidence:'exact' as const,baseClass:null}))};
  const runtime=ts.createSourceFile('runtime.js',`
    function __ark_impl_11(__ark_env,__ark_funcObj,__ark_newTarget,__ark_thisValue,arg0){__ark_thisValue.value=arg0;return __ark_thisValue;}
    function __ark_impl_12(__ark_env,__ark_funcObj,__ark_newTarget,__ark_thisValue,arg0){
      const value=__ark_superCall(__ark_funcObj,__ark_newTarget,[arg0]);__ark_superCorrectCall(__ark_thisValue,1);return value;}
  `,ts.ScriptTarget.ES2022,true,ts.ScriptKind.JS);
  const result=renderReadableSource(file,runtime,new Map(),[],undefined,{
    bodies:new Map([['base',runtime.statements[0] as ts.FunctionDeclaration],['child',runtime.statements[1] as ts.FunctionDeclaration]]),
    localClassBases:new Map([['child','base']]),derivedClasses:new Map([['base',false],['child',true]]),
    initializers:new Set(),declarationOrder:['base','child'],scopes:new Map(),nestedKeys:new Set(),moduleClasses:new Set(['base','child']),
    creation:()=>undefined,
  });
  assert.match(result.text,/class Child extends Base/);assert.doesNotMatch(result.text,/__ark_superCall/);
  const api=runInNewContext(result.text+'\n({Base,Child})',{
    __ark_superCorrectCall:(value:unknown,mode:number)=>{if(mode===1&&value!==undefined)throw new ReferenceError('initialized');},
  });
  const instance=new api.Child(9);assert.equal(instance.value,9);assert.ok(instance instanceof api.Base);
});

function summary(id: string, entityId: string, displayName: string): FunctionSummary {
  return { id, entityId, displayName, emittedName: `__ark_impl_${entityId}`, status: "emitted", reasons: [],
    blocks: 1, operations: 1, instructions: 1, opaqueOperations: 0 };
}

function sourceFunction(id: string, entityId: string, className: string) {
  return { ...summary(id, entityId, className), symbolName: "constructor", qualifiedName: `${className}.constructor`,
    memberKind: "constructor" as const, sourcePath: "Ability.js", sourceLine: 1, className };
}
