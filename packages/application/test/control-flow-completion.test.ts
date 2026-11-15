import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { HeadlessProjectSession, LightweightProjectPreparationService, ProjectService } from '../src/index.js';
import * as abc from '@arkreverse/abckit';
import * as sir from '@arkreverse/sir';
import { planFunctionControlFlow, analyzeAsyncProtocol } from '@arkreverse/recover';
import { sourceScript } from './source-script-helper.js';
import { executeControlledRaw, type RawExecutionStep } from './raw-execution-helper.js';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const workerPath = join(root, 'build/dev/native/arkr-raw-inspect');
const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');

test('region composition preserves iterator completion, catches, shared finally and local retention', async t => {
  try { await access(workerPath); } catch { t.skip('Native worker unavailable'); return; }
  const manifest = JSON.parse(await readFile(join(root, 'fixtures/recovery-d4/compiled.json'), 'utf8'));
  for (const source of manifest.sources) assert.equal(hash(await readFile(join(root, source.path))), source.sha256);
  const temporary = await mkdtemp(join(tmpdir(), 'arkreverse-d4-'));
  try {
    for (const fixture of manifest.fixtures) {
      const bytes = Buffer.from(fixture.base64, 'base64'); assert.equal(hash(bytes), fixture.sha256);
      const inputPath = join(temporary, fixture.id + '.abc'), projectPath = join(temporary, fixture.id + '.arkr');
      await writeFile(inputPath, bytes);
      const project = await ProjectService.create(projectPath);
      try { await new LightweightProjectPreparationService(project).prepare({ inputPath, workerPath }); }
      finally { await project.close(); }
      const session = await HeadlessProjectSession.open(projectPath, { readOnly: true, workerPath });
      try {
        const unit = session.sourceUnits()[0]!;
        const low = await session.getSource({ sourceUnitKey: unit.sourceUnitKey, mode: 'low-level-js' });
        const readable = await session.getSource({ sourceUnitKey: unit.sourceUnitKey });
        assert.equal(readable.view.syntax, 'valid', fixture.id);
        assert.equal(readable.view.coverage.counts.generated, unit.functionCount, fixture.id);
        assert.equal(readable.result.generation?.fallbackReason, null, fixture.id);
        const names = 'iterate,abrupt,nested,catches,protectedLoops,finalizers,sharedFinally,routedFinally';
        const source = (await readFile(join(root, fixture.source), 'utf8')).replace(/^export /gm, '');
        const original = runInNewContext(source + `\n({${names}})`);
        const recovered = runInNewContext(low.view.text + '\n' + sourceScript(readable.view.text) + `\nfunc_main_0();({${names}})`, {}, { timeout: 1000 });
        const initializer = unit.internalFunctions.find(fn => fn.originalName === 'func_main_0')!;
        const exports = unit.exports.filter(e => e.localCellIndex !== null).map(e =>
          `${JSON.stringify(e.exportedName)}:__ark_loadLocalModule(${JSON.stringify(unit.moduleName)},${e.localCellIndex})`);
        const raw = runInNewContext(low.view.text + `\n__ark_createClosure(${JSON.stringify(initializer.entityKey)},null,'func_main_0',0)();({${exports}})`, {}, { timeout: 1000 });
        const span = (name: string) => {
          const entity = readable.view.functions.find(fn => fn.displayName === name)!.entityKey;
          const result = readable.result.functions.find(fn => fn.functionId === entity)!;
          return { result, text: readable.view.text.slice(result.functionSpan!.start.offset, result.functionSpan!.end.offset) };
        };
        for (const name of ['iterate', 'abrupt']) {
          const item = span(name);
          assert.equal(item.result.controlFlow!.strategy, 'region-reduction');
          assert.equal(item.result.controlFlow!.localDispatchers, 0);
          assert.match(item.text, /for \(/); assert.match(item.text, / of /);
          assert.doesNotMatch(item.text, /__ark_getIterator|__ark_dispatchState|\.next\(|\.return\(/);
          assert.ok(item.result.controlFlow!.reductionCounts!['for-of']! > 0);
        }
        assert.equal(span('catches').result.controlFlow!.reductionCounts!['try-catch'], 2);
        assert.equal(span('protectedLoops').result.controlFlow!.localDispatchers, 0);
        assert.equal(span('sharedFinally').result.controlFlow!.reductionCounts!['try-finally'], 2);
        assert.equal((span('sharedFinally').text.match(/finally \{/g) ?? []).length, 2);
        assert.doesNotMatch(span('sharedFinally').text, /__ark_hole\s*[!=]/);
        assert.equal(span('nested').result.controlFlow!.strategy, 'region-reduction');
        assert.equal(span('nested').result.controlFlow!.localDispatchers, 1, 'unknown cross-loop cleanup is locally retained');

        const independent: Record<string, (...args: unknown[]) => unknown> = {};
        const independentTrace: Record<string, RawExecutionStep[]> = {};
        const random = await abc.AbcRandomAccessSession.open(inputPath, { workerPath });
        try {
          await random.readRecordCatalogPage({});
          for (const name of ['nested', 'finalizers']) {
            const target = unit.internalFunctions.find(fn => fn.originalName.endsWith('#' + name))!;
            const loaded = await random.readFunction(target.entityKey);
            const parent = abc.createEntityKey({ artifactId: random.artifactId, formatNamespace: random.formatNamespace,
              entityKind: 'class', rawEntityId: target.originalRecordEntityId });
            const originalRaw = abc.toRawSnapshotFunction(loaded.function, parent);
            independent[name] = (...args) => {
              const trace: RawExecutionStep[] = [];
              independentTrace[name] = trace;
              return executeControlledRaw(originalRaw, loaded.referencedStrings, args, trace);
            };
          }
          const target=unit.internalFunctions.find(fn=>fn.originalName.endsWith('#iterate'))!;
          const loaded=await random.readFunction(target.entityKey);
          const parent=abc.createEntityKey({artifactId:random.artifactId,formatNamespace:random.formatNamespace,entityKind:'class',rawEntityId:target.originalRecordEntityId});
          const rawFunction=abc.toRawSnapshotFunction(loaded.function,parent),cfg=abc.buildBytecodeCfg(rawFunction);
          const catalog=(await abc.loadBytecodeSemanticsCatalogForVersion(fixture.abcVersion))!;
          const imported=sir.importRawCfgFunction(rawFunction,cfg,catalog,{artifactId:random.artifactId,rawSnapshotId:'d4-controlled',
            bytecodeCfgSnapshotId:'d4-controlled',profileId:catalog.profileId,moduleName:unit.moduleName,role:'top-level',
            stringsByEntityId:new Map(loaded.referencedStrings.map(s=>[s.entityId,s]))});
          const program=sir.lowerSir(sir.buildSir(imported),catalog),fn=program.functions[0]!,ast=sir.planLoweredSir(program).functions[0]!;
          const hasLoop=(candidate:sir.SirFunction)=>planFunctionControlFlow(candidate,ast,analyzeAsyncProtocol(candidate),undefined,true)
            .controlFlow.reductions?.some(s=>s.operator==='for-of')??false;
          assert.equal(hasLoop(fn),true);
          const flow=planFunctionControlFlow(fn,ast,analyzeAsyncProtocol(fn),undefined,true);
          for(const step of flow.controlFlow.reductions!.filter(s=>s.operator==='for-of'))for(const id of step.operationIds)
            assert.ok(span('iterate').result.operationSpans.some(s=>s.sourceEntityId===id),id);
          assert.equal('reductions' in span('iterate').result.controlFlow!,false,'complete graphs stay transient');
          const returned=fn.operations.find(op=>op.kind==='Dyn.Ldobjbyname'&&op.payload.values.some(p=>p.kind==='string'&&p.displayText==='return'))!;
          const mutate=(id:string,change:(op:sir.SirOperation)=>sir.SirOperation)=>({...fn,operations:fn.operations.map(op=>op.operationId===id?change(op):op)});
          assert.equal(hasLoop(mutate(returned.operationId,op=>({...op,payload:{...op.payload,values:op.payload.values.map(p=>p.kind==='string'?{...p,displayText:'close'}:p)}}))),false);
          const guard=fn.operations.find(op=>op.kind==='Guard.Object')!,done=fn.operations.find(op=>op.kind==='Dyn.Ldobjbyname'&&op.payload.values.some(p=>p.kind==='string'&&p.displayText==='done'))!;
          if(guard.blockId===done.blockId){
            const reordered={...fn,blocks:fn.blocks.map(b=>b.blockId===guard.blockId?{...b,operationIds:b.operationIds.map(id=>id===guard.operationId?done.operationId:id===done.operationId?guard.operationId:id)}:b)};
            assert.equal(hasLoop(reordered),false,'done getter cannot move before object validation');
          }
          const catches=fn.operations.filter(op=>op.kind==='Core.CatchPhi');
          const originalCatch=fn.exceptionRegions!.find(r=>r.protectedBlockIds.some(id=>fn.operations.some(op=>op.blockId===id&&op.kind==='Dyn.Callarg1')))!.handlerBlockId;
          const bodyError=catches.find(op=>op.blockId===originalCatch)!.resultValueIds[0]!,closeError=catches.find(op=>op.blockId!==originalCatch)!.resultValueIds[0]!;
          // Changing the rethrow value to the close error must never be accepted
          // as native IteratorClose, where an existing body throw has priority.
          const pending=[catches.find(c=>c.resultValueIds.includes(closeError))!.blockId],seen=new Set<string>();
          let throwId:string|undefined;
          while(pending.length&&!throwId){const id=pending.pop()!;if(seen.has(id))continue;seen.add(id);
            throwId=fn.operations.find(op=>op.blockId===id&&op.kind==='Control.Throw')?.operationId;
            pending.push(...fn.edges.filter(e=>e.fromBlockId===id&&e.kind!=='exception').map(e=>e.toBlockId));}
          let changed=false;
          const wrongRethrow={...fn,operations:fn.operations.map(op=>{
            if(op.operationId!==throwId)return op;
            changed=true;return{...op,operandValueIds:[closeError]};
          })};
          assert.ok(bodyError&&changed);assert.equal(hasLoop(wrongRethrow),false);
        } finally { await random.close(); }

        // Every abstract IteratorClose state also receives a concrete JS trace.
        const scenarios = ['ok', 'next-get', 'next-call', 'next-result', 'done', 'value', 'body',
          'return-get', 'return-call', 'return-result', 'return-null', 'return-absent', 'return-noncallable'];
        for (const name of ['iterate','abrupt']) for (const mode of ['continue','break','return']) for (const scenario of scenarios) {
          const execute = (api: any) => {
            const log: string[] = [], marker = {}; let index = 0;
            const iterable = { [Symbol.iterator]() {
              log.push('iterator');
              return {
                get next() {
                  log.push('next:get'); if (scenario === 'next-get') throw marker;
                  return function () {
                    log.push('next:' + index); if (scenario === 'next-call') throw marker;
                    if (scenario === 'next-result') return 3;
                    const value = index++;
                    return { get done() { log.push('done:' + value); if (scenario === 'done') throw marker; return value === 3; },
                      get value() { log.push('value:' + value); if (scenario === 'value') throw marker; return value; } };
                  };
                },
                get return(): any {
                  log.push('return:get'); if (scenario === 'return-get') throw marker;
                  if (scenario === 'return-absent') return undefined;
                  if (scenario === 'return-null') return null;
                  if (scenario === 'return-noncallable') return 3;
                  return function () { log.push('return:call'); if (scenario === 'return-call') throw marker;
                    return scenario === 'return-result' ? 3 : {}; };
                },
              };
            } };
            const visit = (value: number) => { log.push('visit:' + value);
              if (scenario === 'body' || name === 'iterate' && scenario.startsWith('return-')) throw marker;
              return value !== 1; };
            let result: unknown;
            try { const value = api[name](iterable, visit, mode); result = Array.isArray(value) ? Array.from(value) : value; }
            catch (error) { result = error === marker ? 'marker' : (error as Error).name; }
            return { log, result };
          };
          assert.deepEqual(execute(recovered), execute(original), fixture.id + ':' + name + ':' + mode + ':' + scenario);
          assert.deepEqual(execute(recovered), execute(raw), 'Raw/readable trace parity: ' + scenario);
        }
        for (const api of [original,raw,recovered]) {
          const log: string[] = [];
          assert.equal(api.catches((value: unknown) => { log.push(String(value)); if(value==='a')throw 'caught-a';return 2; }),4);
          assert.deepEqual(log,['a','caught-a','b']);
          assert.equal(api.protectedLoops((n: unknown) => { if(n===1)throw 'caught';return 2; }),8);

          for(const fail of ['none','a','b']) {
            const events:unknown[]=[],marker={};let result:unknown;
            try{result=api.routedFinally((value:unknown)=>{events.push(value);if(value===fail)throw marker;});}
            catch(error){assert.equal(error,marker);result='marker';}
            assert.deepEqual(events,fail==='a'?['a',2]:['a','b',3]);assert.equal(result,fail==='none'?3:'marker');
          }
          for(const fail of ['none','body','inner','outer']) {
            const events: string[] = [], marker = {};
            try { assert.equal(api.sharedFinally((s: string)=>{events.push(s);if(s===fail)throw marker;}),5); assert.equal(fail,'none'); }
            catch(error) { assert.equal(error,marker); }
            assert.deepEqual(events,['body','inner','outer']);
          }
        }
        const nestedResult=(api:any)=>{try{return Array.from(api.nested([1,2],[1,2,3],()=>{}));}
          catch(error){return(error as Error).name;}};
        assert.deepEqual(nestedResult(original),[2,3]);
        assert.equal(nestedResult(independent),'TypeError','direct register execution already fails in the supplied ABC');
        const next = independentTrace.nested!.find(step=>step.mnemonic==='callthis0')!.accumulator;
        assert.equal(typeof next,'function');
        assert.ok(independentTrace.nested!.some(step=>step.mnemonic==='sta'&&step.accumulator===undefined&&
          step.registers[0]?.[1]===next),'the original bytecode overwrites its saved outer next with undefined');
        assert.deepEqual(nestedResult(raw),nestedResult(independent),'Raw matches independent register execution');
        assert.deepEqual(nestedResult(recovered),nestedResult(raw),'unknown nested protocol keeps Raw behavior');
        for (const [left,right] of [[[],[1]],[[1],[]],[[1,2],[1]],[[1,2],[2]]]) for (const throwing of [false,true]) {
          const execute=(api:any)=>{const log:number[][]=[],marker={};let result:unknown;
            try{result=Array.from(api.nested(left,right,(a:number,b:number)=>{log.push([a,b]);if(throwing)throw marker;}));}
            catch(error){result=error===marker?'marker':(error as Error).name;}
            return {log,result};};
          assert.deepEqual(execute(recovered),execute(independent));
          assert.deepEqual(execute(raw),execute(independent));
          if(throwing||!right!.includes(2))assert.deepEqual(execute(independent),execute(original));
        }

        // This compiler artifact differs from its source even when CFG/SSA and
        // all JS generators are bypassed. Check raw execution, low and readable
        // separately; never count source-vs-low disagreement as semantic success.
        for(const mode of [false,true]) for(const fail of ['none','body','return','tail','inner','outer']) {
          const execute=(api:any)=>{const log:string[]=[],marker={};let result:unknown;
            try{result=api.finalizers((s:string)=>{log.push(s);if(s===fail)throw marker;return 3;},mode);}
            catch(error){result=error===marker?'marker':(error as Error).name;}
            return{log,result};};
          const lowResult=execute(raw),highResult=execute(recovered),sourceResult=execute(original);
          assert.deepEqual(lowResult,execute(independent),'Raw matches direct original-instruction execution');
          assert.deepEqual(highResult,lowResult,'existing pending-completion behavior must not drift');
          if(mode&&['inner','outer'].includes(fail)) {
            const log = fail==='inner'?['body','return','inner','inner','outer']:['body','return','inner','outer','inner','outer'];
            assert.deepEqual(lowResult,{log,result:'marker'},'pinned artifact cleanup behavior');
            assert.deepEqual(sourceResult,{log:['body','return','inner','outer'],result:'marker'},'source behavior differs before recovery');
            assert.ok(independentTrace.finalizers!.some(step=>step.mnemonic==='callarg1'&&step.handlerPc!==undefined),
              'the throwing cleanup call itself belongs to a protected range');
          }
          else assert.deepEqual(highResult,sourceResult);
        }
      } finally { await session.close(); }
    }
  } finally { await rm(temporary, { recursive: true, force: true }); }
});

test('composes reviewed cross-loop exits and return-bypassed finally without changing completion traces', async t => {
  try { await access(workerPath); } catch { t.skip('Native worker unavailable'); return; }
  const manifest=JSON.parse(await readFile(join(root,'fixtures/recovery-d4/completions.compiled.json'),'utf8'));
  for(const source of manifest.sources)assert.equal(hash(await readFile(join(root,source.path))),source.sha256);
  const temporary=await mkdtemp(join(tmpdir(),'arkreverse-d4-completions-'));
  try {for(const fixture of manifest.fixtures) {
    const bytes=Buffer.from(fixture.base64,'base64');assert.equal(hash(bytes),fixture.sha256);
    const inputPath=join(temporary,fixture.id+'.abc'),projectPath=join(temporary,fixture.id+'.arkr');await writeFile(inputPath,bytes);
    const project=await ProjectService.create(projectPath);
    try{await new LightweightProjectPreparationService(project).prepare({inputPath,workerPath});}finally{await project.close();}
    const session=await HeadlessProjectSession.open(projectPath,{readOnly:true,workerPath});
    const random=await abc.AbcRandomAccessSession.open(inputPath,{workerPath});
    try {
      const unit=session.sourceUnits()[0]!,low=await session.getSource({sourceUnitKey:unit.sourceUnitKey,mode:'low-level-js'}),
        high=await session.getSource({sourceUnitKey:unit.sourceUnitKey});
      assert.equal(high.result.generation?.fallbackReason,null,fixture.id);
      assert.equal(high.view.syntax,'valid');assert.equal(high.view.coverage.counts.generated,unit.functionCount);
      const names='crossTransfers,guardedReturn';
      const original=runInNewContext((await readFile(join(root,fixture.source),'utf8')).replace(/^export /gm,'')+`\n({${names}})`);
      const recovered=runInNewContext(low.view.text+'\n'+sourceScript(high.view.text)+`\nfunc_main_0();({${names}})`,{},{timeout:1000});
      const initializer=unit.internalFunctions.find(fn=>fn.originalName==='func_main_0')!;
      const exports=unit.exports.filter(e=>e.localCellIndex!==null).map(e=>`${JSON.stringify(e.exportedName)}:__ark_loadLocalModule(${JSON.stringify(unit.moduleName)},${e.localCellIndex})`);
      const lower=runInNewContext(low.view.text+`\n__ark_createClosure(${JSON.stringify(initializer.entityKey)},null,'func_main_0',0)();({${exports}})`,{},{timeout:1000});
      const direct:Record<string,(...args:unknown[])=>unknown>={};
      await random.readRecordCatalogPage({});
      for(const name of names.split(',')) {
        const target=unit.internalFunctions.find(fn=>fn.originalName.endsWith('#'+name))!;
        const loaded=await random.readFunction(target.entityKey),parent=abc.createEntityKey({artifactId:random.artifactId,
          formatNamespace:random.formatNamespace,entityKind:'class',rawEntityId:target.originalRecordEntityId});
        const raw=abc.toRawSnapshotFunction(loaded.function,parent);
        direct[name]=(...args)=>executeControlledRaw(raw,loaded.referencedStrings,args);
        const result=high.result.functions.find(fn=>fn.functionId===target.entityKey)!;
        const text=high.view.text.slice(result.functionSpan!.start.offset,result.functionSpan!.end.offset);
        assert.equal(result.controlFlow!.strategy,'region-reduction');assert.equal(result.controlFlow!.localDispatchers,0);
        assert.doesNotMatch(text,/__ark_dispatchState|__ark_hole\s*[!=]/);
        if(name==='crossTransfers') {
          assert.equal(result.controlFlow!.reductionCounts!['for-of'],1);assert.match(text,/ of /);
          assert.doesNotMatch(text,/__ark_getIterator|\.next\(|\.return\(/);
        } else {
          assert.equal(result.controlFlow!.reductionCounts!['try-finally'],2);
          assert.equal((text.match(/finally \{/g)??[]).length,2);
        }
        for(const op of result.operationSpans)assert.ok(op.sourceEntityId);
      }
      const scenarios=['none','next-get','next-call','next-result','done','value','body','return-get','return-call',
        'return-result','return-null','return-absent','return-noncallable'];
      for(const mode of ['normal','continue','break'])for(const scenario of scenarios) {
        const execute=(api:any)=>{
          const log:unknown[]=[],marker={};let result:unknown;
          const iterable={ [Symbol.iterator](){log.push('iterator');let index=0;return{
            get next(){log.push('next:get');if(scenario==='next-get')throw marker;return()=>{
              log.push('next:'+index);if(scenario==='next-call')throw marker;if(scenario==='next-result')return 3;
              const n=++index;return{get done(){log.push('done:'+n);if(scenario==='done')throw marker;return n===4;},
                get value(){log.push('value:'+n);if(scenario==='value')throw marker;return n;}};};},
            get return():any{log.push('return:get');if(scenario==='return-get')throw marker;
              if(scenario==='return-null')return null;if(scenario==='return-absent')return undefined;
              if(scenario==='return-noncallable')return 3;return()=>{log.push('return:call');if(scenario==='return-call')throw marker;return scenario==='return-result'?3:{};};},
          };}};
          try{result=Array.from(api.crossTransfers(iterable,(a:number,b:number)=>{log.push([a,b]);if(scenario==='body'&&b===1)throw marker;},mode));}
          catch(error){result=error===marker?'marker':(error as Error).name;}
          return{log,result};
        };
        const expected=execute(original);
        assert.deepEqual(execute(direct),expected,'input/source: '+fixture.id+':'+mode+':'+scenario);
        assert.deepEqual(execute(lower),expected,'low: '+fixture.id+':'+mode+':'+scenario);
        assert.deepEqual(execute(recovered),expected,'readable: '+fixture.id+':'+mode+':'+scenario);
      }
      for(const mode of [false,true])for(const fail of ['none','body','return','tail','inner','outer'])for(const snapshot of [false,true]) {
        const execute=(api:any)=>{const log:string[]=[],marker={},token={state:'return'};let result:unknown;
          try{result=api.guardedReturn((s:string)=>{log.push(s);if(s==='inner'||s==='outer')token.state=s;
            if(s===fail)throw marker;return snapshot?token:3;},mode);
            if(result===token)result={returned:'same-object',state:token.state};}
          catch(error){result=error===marker?'marker':(error as Error).name;}
          return{log,result};};
        const expected=execute(original);
        assert.deepEqual(execute(direct),expected,'finally input/source: '+fixture.id+':'+mode+':'+fail);
        assert.deepEqual(execute(lower),expected,'finally low: '+fixture.id+':'+mode+':'+fail);
        assert.deepEqual(execute(recovered),expected,'finally readable: '+fixture.id+':'+mode+':'+fail);
      }
    } finally {await random.close();await session.close();}
  }} finally {await rm(temporary,{recursive:true,force:true});}
});
