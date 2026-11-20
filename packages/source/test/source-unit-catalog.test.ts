import assert from "node:assert/strict";
import test from "node:test";
import {
  buildSourceUnitCatalog,
  refreshCatalogMemberEvidence,
  type RawSourceUnitFunctionInput,
  type RecoveryContextInput,
} from "../src/index.js";

const artifactId = `sha256:${"a".repeat(64)}`;

test('opening legacy catalogs repairs bundle import and re-export links without changing persisted input', () => {
  const base = buildSourceUnitCatalog({ artifactId, rawSnapshotId: 'raw', recoveryContextId: null,
    classes: [{ entityId: '10', name: 'Lapp/Entry;', module: true }],
    functions: [raw('entry', '1', '10', '#*#main')], context: null });
  const entry = { ...base.units[0]!, imports: [{ kind: 'regular' as const, recordIndex: 0,
    localName: 'Util', importedName: 'Util', moduleRequest: '@bundle:app/common/index', resolvedModuleName: null }] };
  const barrel = { ...base.units[0]!, moduleName: 'Lapp/common/index;', imports: [],
    exports: [{ kind: 'indirect' as const, recordIndex: 0, exportedName: 'Util', importedName: 'Util',
      localName: null, localCellIndex: null, moduleRequest: '@bundle:app/common/Util', resolvedModuleName: null }] };
  const target = { ...base.units[0]!, moduleName: 'Lapp/common/Util;', imports: [], exports: [] };
  const legacy = { ...base, units: [entry, barrel, target] };
  const context: RecoveryContextInput = { functions: [], classBuffers: [], modules: [] };
  const repaired = refreshCatalogMemberEvidence(legacy, context);
  assert.equal(repaired.units[0]!.imports[0]!.resolvedModuleName, barrel.moduleName);
  assert.equal(repaired.units[1]!.exports[0]!.resolvedModuleName, target.moduleName);
  assert.notEqual(repaired.catalogId, legacy.catalogId);
  assert.equal(legacy.units[0]!.imports[0]!.resolvedModuleName, null);
  assert.equal(legacy.units[1]!.exports[0]!.resolvedModuleName, null);
  assert.equal(refreshCatalogMemberEvidence(repaired, context), repaired);
});

test("builds a complete directory, class and inheritance catalog without source text", () => {
  const functions = [
    raw("base", "1", "10", "#~@0=#Base"),
    raw("child", "2", "10", "#~@1=#Child"),
    raw("method", "3", "10", "#~@1>#run"),
    raw("owner", "4", "10", "#*#main"),
  ];
  const classSite = (operationId: string) => ({
    ownerRawEntityKey: "owner",
    operationId,
    kind: "class-constructor" as const,
  });
  const context: RecoveryContextInput = {
    functions: [
      {
        rawEntityKey: "base", entityId: "1", functionId: "base",
        moduleName: "L&demo/classes&;", name: "#~@0=#Base", role: "method", parameterCount: 0,
        definitionSites: [{ ...classSite("owner@pc:1:op"), baseClass: {
          kind: "none", name: null, rawFunctionEntityKey: null, valueId: "hole",
          operationId: "hole-op", certainty: "exact",
        } }],
      },
      {
        rawEntityKey: "child", entityId: "2", functionId: "child",
        moduleName: "L&demo/classes&;", name: "#~@1=#Child", role: "method", parameterCount: 0,
        definitionSites: [{ ...classSite("owner@pc:2:op"), baseClass: {
          kind: "class", name: "Base", rawFunctionEntityKey: "base", valueId: "base-value",
          operationId: "owner@pc:1:op", certainty: "exact",
        } }],
      },
      {
        rawEntityKey: "method", entityId: "3", functionId: "method",
        moduleName: "L&demo/classes&;", name: "#~@1>#run", role: "method", parameterCount: 1,
        definitionSites: [{ ownerRawEntityKey: "owner", operationId: "owner@pc:2:op", kind: "class-method" }],
      },
      {
        rawEntityKey: "owner", entityId: "4", functionId: "owner",
        moduleName: "L&demo/classes&;", name: "#*#main", role: "top-level", parameterCount: 0,
        definitionSites: [],
      },
    ],
    classBuffers: [{ rawEntityKey: "buffer", status: "decoded", methods: [{
      name: "run", kind: "method", rawFunctionEntityKey: "method", length: 1, static: false,
    }] }],
    modules: [{ moduleName: "L&demo/classes&;", moduleRecordEntityId: "99", imports: [], exports: [] }],
  };

  const catalog = buildSourceUnitCatalog({
    artifactId,
    rawSnapshotId: `sha256:${"b".repeat(64)}`,
    recoveryContextId: `sha256:${"c".repeat(64)}`,
    classes: [{ entityId: "10", name: "L&demo/classes&;", module: true }],
    functions,
    context,
  });

  assert.equal(catalog.status, "complete");
  assert.equal(catalog.enumerationComplete, true);
  assert.deepEqual(catalog.counts, {
    rawRecords: 1, sourceUnits: 1, classes: 2, functions: 4, assignedFunctions: 4,
  });
  const unit = catalog.units[0]!;
  assert.equal(unit.logicalPath, "demo/classes.ts");
  assert.deepEqual(unit.originalRecordEntityIds, ["10"]);
  assert.equal(unit.moduleRecordEntityId, "99");
  assert.match(unit.sourceUnitKey, /^source-unit:v1:sha256:[0-9a-f]{64}$/);
  const child = unit.classes.find((item) => item.displayName === "Child")!;
  const base = unit.classes.find((item) => item.displayName === "Base")!;
  assert.equal(child.baseClass?.targetClassUnitKey, base.classUnitKey);
  assert.equal(child.baseClass?.certainty, "exact");
  assert.equal(child.methods[0]?.originalName, "#~@1>#run");
  assert.equal(child.methods[0]?.displayName, "run");
});

test("retains complete function enumeration when structural context is absent", () => {
  const catalog = buildSourceUnitCatalog({
    artifactId,
    rawSnapshotId: `sha256:${"d".repeat(64)}`,
    recoveryContextId: null,
    classes: [{ entityId: "20", name: "L&demo/plain&;", module: true }],
    functions: [raw("plain", "5", "20", "plain")],
    context: null,
  });
  assert.equal(catalog.status, "partial");
  assert.equal(catalog.enumerationComplete, true);
  assert.equal(catalog.counts.assignedFunctions, 1);
  assert.equal(catalog.units[0]?.internalFunctions[0]?.originalName, "plain");
});

function raw(
  entityKey: string,
  entityId: string,
  classEntityId: string,
  name: string,
): RawSourceUnitFunctionInput {
  return {
    entityKey,
    entityId,
    classEntityId,
    name,
    hasBody: true,
    instructionCount: Number(entityId),
    totalCodeBytes: String(Number(entityId) * 4),
  };
}

test('catalog member refresh scans the global function facts once across many modules',async()=>{
 const {refreshCatalogMemberEvidence}=await import('../src/index.js');
 const modules=128;let visited=0;
 const functions:RecoveryContextInput['functions'][number][]=[];
 const units:import('../src/index.js').SourceUnit[]=[];
 const fn=(id:string,name:string,kind:import('../src/index.js').SourceUnitFunction['memberKind']):import('../src/index.js').SourceUnitFunction=>({
  entityKey:id,originalEntityId:id.replace(/\D/g,''),originalRecordEntityId:'1',originalName:name,displayName:name,qualifiedName:name,
  memberKind:kind,sourceLine:null,hasBody:true,instructionCount:1,totalCodeBytes:'1',
 });
 for(let i=0;i<modules;i++){
  const constructor=fn('ctor'+i,'constructor','constructor'),member=fn('member'+i,'legacy','method');
  functions.push({get rawEntityKey(){visited++;return member.entityKey;},entityId:String(i),functionId:member.entityKey,
   moduleName:'Lmodule'+i+';',name:'value',role:'method',definitionSites:[{ownerRawEntityKey:'init'+i,operationId:'op'+i,kind:'class-method',
    member:{constructorKey:constructor.entityKey,name:'value',kind:'getter',static:i%2===0,definitionOperationId:'op'+i}}]});
  units.push({sourceUnitKey:`source-unit:v1:sha256:${i.toString(16).padStart(64,'0')}`,unitKind:'module',originalRecordEntityIds:['1'],logicalPath:'module'+i+'.ts',
   moduleName:'Lmodule'+i+';',pathEvidence:'module',imports:[],exports:[],classes:[{classUnitKey:`source-unit:v1:sha256:${(i+modules).toString(16).padStart(64,'0')}`,
    displayName:'Class'+i,constructor,methods:[member],confidence:'exact',baseClass:null}],functions:[],internalFunctions:[],functionCount:2});
 }
 const context:RecoveryContextInput={functions,classBuffers:[],modules:[]};
 const catalog:import('../src/index.js').SourceUnitCatalogV1={schemaVersion:1,kind:'source-unit-catalog',catalogId:'old',artifactId,rawSnapshotId:'snapshot',recoveryContextId:'context',
  status:'complete',enumerationComplete:true,counts:{rawRecords:modules,sourceUnits:modules,classes:modules,functions:modules*2,assignedFunctions:modules*2},units};
 const result=refreshCatalogMemberEvidence(catalog,context);
 assert.equal(visited,modules,'global identities are indexed once, not once per source unit');
 assert.notEqual(result.catalogId,catalog.catalogId);
 for(const [i,unit]of result.units.entries()){
  assert.equal(unit.sourceUnitKey,units[i]!.sourceUnitKey);assert.equal(unit.classes[0]!.methods[0]!.memberKind,'getter');
  assert.equal(unit.classes[0]!.methods[0]!.displayName,'value');assert.equal(unit.classes[0]!.methods[0]!.staticMember,i%2===0);
 }
 assert.ok(catalog.units.every(unit=>unit.classes[0]!.methods[0]!.memberKind==='method'),'immutable old catalog remains untouched');
 visited=0;assert.equal(refreshCatalogMemberEvidence(result,context),result,'already-current catalog preserves identity');assert.equal(visited,modules);
});
