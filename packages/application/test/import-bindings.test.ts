import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { HeadlessProjectSession, LightweightProjectPreparationService, ProjectService } from '../src/index.js';
import { sourceScript } from './source-script-helper.js';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const workerPath = join(root, 'build/dev/native/arkr-raw-inspect');
const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');

test('official release/debug fixtures preserve captures, partial runtime access and live/deferred imports', async t => {
  try { await access(workerPath); } catch { t.skip('Native worker unavailable'); return; }
  const manifest = JSON.parse(await readFile(join(root, 'fixtures/recovery-d23/compiled.json'), 'utf8'));
  for (const source of manifest.sources) assert.equal(hash(await readFile(join(root, source.path))), source.sha256);
  const temporary = await mkdtemp(join(tmpdir(), 'arkreverse-d23-'));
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
        assert.equal(readable.result.readableSource?.organization?.scopeHelperInference, false);
        const text = readable.view.text;
        if (fixture.id.startsWith('captures')) {
          const names = 'moduleValues,protectedCounter,suspended,blocks,early,throwingWrite,iterations,rotations,mixed,writers,Example';
          const originalText = await readFile(join(root, fixture.source), 'utf8');
          const original = runInNewContext(originalText.replace(/^export /gm, '') + `\n({${names}})`);
          const recovered = runInNewContext(low.view.text + '\n' + sourceScript(text) + `\nfunc_main_0();({${names}})`, {}, { timeout: 1000 });
          assert.equal(readable.result.readableSource?.metrics.inputParses, 0);
          assert.ok(readable.result.readableSource?.operationRanges?.some(range => range.cellIds.length > 0));
          const origins = readable.view.origins.filter(origin => origin.precision === 'region');
          assert.ok(origins.length > 0);
          const writer = readable.view.functions.find(fn => fn.displayName === 'writers')!;
          assert.ok(writer);
          const declarationRanges = readable.result.readableSource?.operationRanges?.filter(range => range.declaration) ?? [];
          assert.ok(declarationRanges.length > 0, 'absorbed initializer operations keep a declaration range');
          for (const origin of origins) if ('range' in origin) for (const location of origin.locations) {
            const owner = readable.view.functions.find(fn => fn.entityKey === location.functionEntityKey)!;
            const declaration = declarationRanges.find(range => range.functionEntityKey === owner.entityKey &&
              range.start === origin.range.start && range.end === origin.range.end);
            assert.ok(declaration || owner.bodyRange && origin.range.start >= owner.bodyRange.start && origin.range.end <= owner.bodyRange.end);
            // Retain the old binding fixture's cross-view assertion on its merged
            // writer. Complex regions can include transfers with no low JS span.
            if (location.functionEntityKey === writer.entityKey) assert.ok(low.view.origins.some(item => 'range' in item && item.locations.some(raw =>
              raw.functionEntityKey === location.functionEntityKey && raw.startPc === location.startPc && raw.endPcExclusive === location.endPcExclusive)),
              JSON.stringify(location));
          }
          const declarationOrigin = origins.find(origin => 'range' in origin && declarationRanges.some(range =>
            range.start === origin.range.start && range.end === origin.range.end));
          assert.ok(declarationOrigin && 'range' in declarationOrigin);
          const location = declarationOrigin.locations[0]!;
          const target = (await session.navigation.locate(location.functionEntityKey, 'readable-js', location.startPc))[0];
          assert.equal(target?.precision, 'region');
          assert.deepEqual(target?.range, declarationOrigin.range);
          const origin = origins.find(item => 'range' in item && item.locations.some(location => location.functionEntityKey === writer.entityKey))!;
          assert.ok(origin);
          if ('range' in origin) {
            const location = origin.locations[0]!;
            assert.equal((await session.navigation.locate(location.functionEntityKey, 'readable-js', location.startPc))[0]?.precision, 'region');
          }
          for (const api of [original, recovered]) {
            {
            const [write, read] = api.writers(3), [otherWrite, otherRead] = api.writers(10);
            assert.equal(read(), 3); assert.equal(write(6), undefined); assert.equal(read(), 6);
            assert.equal(otherRead(), 10); otherWrite(12); assert.equal(otherRead(), 12); assert.equal(read(), 6);
            assert.equal(new api.Example().tag(), 'BindingsFixture');
            }
            for (const fail of [false, true]) {
              const [write, read] = api.protectedCounter(4, fail), [other] = api.protectedCounter(20, fail);
              assert.equal(read(), fail ? 9 : 6); assert.equal(write(), fail ? 10 : 7); assert.equal(read(), fail ? 10 : 7);
              assert.equal(other(), fail ? 26 : 23);
              const [callback] = api.blocks(3, fail); assert.equal(callback(), fail ? 14 : 4); assert.equal(callback(), fail ? 15 : 5);
            }
            assert.throws(() => api.early(true), error => (error as Error).name === 'ReferenceError');
            assert.equal(api.early(false)(), 8);
            const assigned = {}, markerWrite = {};
            assert.equal(api.throwingWrite(3, () => assigned)(), assigned);
            assert.equal(api.throwingWrite(3, () => { throw markerWrite; })(), 3);
            assert.deepEqual(Array.from(api.iterations(), (fn: () => number) => fn()), [0, 1, 2]);
            assert.deepEqual(Array.from(api.rotations(), (fn: () => number) => fn()), [0, 1, 2]);
            const [native, opaque, read] = api.mixed(2);
            assert.equal(native(), 3); assert.equal(opaque(), 16); assert.equal(read(), 13);
            assert.equal(native(), 4); assert.equal(opaque(), 18); assert.equal(read(), 14);
            const a = api.moduleValues(), b = api.moduleValues();
            for (let i = 0; i < 4; i++) assert.equal(a[i], b[i], 'module identities must not be duplicated');
            assert.equal(a[2](4), 5); a[0].value = 11; assert.equal(api.moduleValues()[0].value, 11);
            let resume!: () => void, mutate!: (value: number) => void;
            const pause = new Promise<void>(resolve => { resume = resolve; });
            const pending = api.suspended(4, pause, (write: (value: number) => void) => { mutate = write; });
            let mutateOther!: (value: number) => void;
            const other = api.suspended(8, pause, (write: (value: number) => void) => { mutateOther = write; });
            mutate(20); mutateOther(90); resume(); const [after, increment] = await pending;
            assert.equal(after(), 20); assert.equal(increment(), 21); assert.equal(after(), 21);
            const [otherRead] = await other; assert.equal(otherRead(), 90);
            const marker = {}; await assert.rejects(api.suspended(0, Promise.reject(marker), () => {}), error => error === marker);
          }
          assert.match(text, /__ark_createClosure\(/, 'reflected creation keeps the original runtime identity');
          assert.match(text, /Object\.defineProperty\(__ark_env\.slots/);
          continue;
        }
        if (fixture.id.startsWith('unused-lazy')) {
          assert.equal(readable.result.readableSource!.importRecovery!.unobservedBindings, 1);
          assert.equal(readable.result.readableSource!.importBindings![0]!.declaration, 'unobserved');
          assert.doesNotMatch(text, /^import .*unloaded/m);
          assert.match(text, /加载方式待确认/);
          const api = runInNewContext(low.view.text + '\n' + sourceScript(text) + '\nfunc_main_0();({answer})', {}, { timeout: 1000 });
          assert.equal(api.answer(), 42);
          continue;
        }
        const events = readable.result.readableSource!.importEvents!;
        assert.ok(events.length > 0);
        if (fixture.id.startsWith('imports')) {
          assert.ok(events.every(e => e.representation === 'native'));
          assert.doesNotMatch(text, /__ark_loadExternalModule\(/);
          assert.doesNotMatch(text, /__ark_definedLexical\([^;\n]*, \"(?:counter|bump)\"/);
          const directory = join(temporary, fixture.id);
          const { mkdir } = await import('node:fs/promises'); await mkdir(directory);
          const subject = join(directory, 'subject.mjs'), dependency = join(directory, 'dep.mjs');
          await writeFile(dependency, `import { cycleRead } from './subject.mjs';
export const earlyError = (() => { try { cycleRead(); return 'missing error'; } catch(e) { return e.name; } })();
export let counter = 1; export function bump() { counter++; }
`);
          await writeFile(subject, low.view.text + '\n' + text + '\nfunc_main_0();');
          const api = await import(pathToFileURL(subject).href);
          const dep = await import(pathToFileURL(dependency).href);
          assert.equal(dep.earlyError, 'ReferenceError');
          assert.deepEqual(Array.from(api.readTwice(dep.bump)), [1, 2, 2]);
          assert.equal(api.branch(false), 0); assert.equal(api.branch(true), 2); assert.equal(api.invokeBump(), 3);
          const target = readable.view.functions.find(fn => fn.displayName === 'readTwice')!;
          const renamed = await session.getSource({ sourceUnitKey: unit.sourceUnitKey, nameOverlays: { [target.entityKey]: 'counter' } });
          assert.match(renamed.view.text, /counter as counter_2/);
          assert.equal(renamed.view.syntax, 'valid');
          continue;
        }
        assert.ok(events.every(e => e.lazy && e.representation === 'native'));
        assert.equal(events.length, 2);
        assert.match(text, /^import \{ value \} from ["']\.\/lazy-dep\.mjs["'];/m);
        assert.doesNotMatch(text, /__ark_readImport|__ark_loadExternalModule/);
        const initializer = [...unit.functions, ...unit.internalFunctions].find(fn => fn.originalName === 'func_main_0')!;
        const exported = unit.exports.find(item => item.exportedName === 'deferred')!;
        const request = unit.imports[0]!.moduleRequest;
        const run = (mode: 'low' | 'readable', behavior: 'ok' | 'load-error' | 'getter-error' | 'missing') => {
          const log: string[] = [], marker = {}; let value = 2;
          const namespace = { get value() { log.push('read:' + value); if (behavior === 'getter-error') throw marker; return value; } };
          const provider = () => { log.push('load'); if (behavior === 'load-error') throw marker; return behavior === 'missing' ? null : namespace; };
          const setup = `\n__ark_externalModules[${JSON.stringify(request)}] = provider;\n`;
          const boot = mode === 'low' ? `__ark_createClosure(${JSON.stringify(initializer.entityKey)}, null, 'func_main_0', 0)();
({deferred:__ark_loadLocalModule(${JSON.stringify(unit.moduleName)}, ${exported.localCellIndex})})` : 'func_main_0();({deferred})';
          const api = runInNewContext(low.view.text + '\n' + (mode === 'readable' ? sourceScript(text) : '') + setup + boot, { provider }, { timeout: 1000 });
          assert.equal(log.length, 0, 'descriptor construction must not load a module');
          assert.equal(api.deferred(false, () => { throw Error('unreachable'); }), 0); assert.equal(log.length, 0);
          const event = () => { log.push('event'); value++; };
          if (behavior === 'ok') {
            assert.deepEqual(Array.from(api.deferred(true, event)), [2, 3]);
            assert.deepEqual(Array.from(api.deferred(true, event)), [3, 4]);
            assert.deepEqual(log, ['load','read:2','event','read:3','read:3','event','read:4']);
            return log;
          }
          let failure: unknown; try { api.deferred(true, event); } catch (error) { failure = error; }
          if (behavior === 'missing') {
            assert.equal((failure as Error).name, 'ReferenceError'); assert.equal((failure as Error).message, 'value is not defined');
          } else assert.equal(failure, marker);
          assert.ok(!log.includes('event'));
          return log;
        };
        for (const behavior of ['ok','load-error','getter-error','missing'] as const) assert.ok(run('low', behavior).includes('load'));
        const { mkdir } = await import('node:fs/promises');
        const directory = join(temporary, fixture.id);
        await mkdir(directory);
        await writeFile(join(directory, 'lazy-dep.mjs'), 'export let value = 2; export function bump() { value++; }\n');
        await writeFile(join(directory, 'subject.mjs'), low.view.text + '\n' + text + '\nfunc_main_0();\n');
        const esm = await import(pathToFileURL(join(directory, 'subject.mjs')).href);
        const dep = await import(pathToFileURL(join(directory, 'lazy-dep.mjs')).href);
        assert.equal(esm.deferred(false, () => { throw Error('unreachable'); }), 0);
        assert.deepEqual(Array.from(esm.deferred(true, dep.bump)), [2, 3]);
        assert.deepEqual(Array.from(esm.deferred(true, dep.bump)), [3, 4]);
      } finally { await session.close(); }
    }
  } finally { await rm(temporary, { recursive: true, force: true }); }
});
