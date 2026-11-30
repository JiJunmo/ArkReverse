import assert from 'node:assert/strict';
import test from 'node:test';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { HeadlessProjectSession, LightweightProjectPreparationService, ProjectService } from '../src/index.js';
import { sourceScript } from './source-script-helper.js';

const names = ['loopCatch', 'nestedCatch', 'cleanup', 'completion', 'loopCompletion', 'asyncCompletion', 'iterate', 'updates', 'numeric'];

test('M4/M5 release/debug exercise protected loop copies, nested handlers, completion precedence, iterator close and numeric updates', async t => {
  const workspace = fileURLToPath(new URL('../../../../', import.meta.url));
  const workerPath = join(workspace, 'build/dev/native/arkr-raw-inspect');
  try { await access(workerPath); } catch { t.skip('Native worker unavailable'); return; }
  const manifest = JSON.parse(await readFile(join(workspace, 'fixtures/readable-exceptions/compiled.json'), 'utf8'));
  const source = await readFile(join(workspace, manifest.source), 'utf8');
  const hash = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
  assert.equal(hash(source), manifest.sourceSha256);
  const api = (text: string) => runInNewContext(text + '\n({' + names.join(',') + '})', { __ark_env: null }, { timeout: 1000 });
  const original = api(source.replace(/^export /gm, ''));
  const temp = await mkdtemp(join(tmpdir(), 'arkreverse-readable-exceptions-'));
  try {
    for (const fixture of manifest.fixtures) {
      const bytes = Buffer.from(fixture.base64, 'base64');
      assert.equal(hash(bytes), fixture.sha256);
      const inputPath = join(temp, fixture.id + '.abc'), projectPath = join(temp, fixture.id + '.arkr');
      await writeFile(inputPath, bytes);
      const project = await ProjectService.create(projectPath);
      try { await new LightweightProjectPreparationService(project).prepare({ inputPath, workerPath }); }
      finally { await project.close(); }
      const session = await HeadlessProjectSession.open(projectPath, { readOnly: true, workerPath });
      try {
        const unit = session.sourceUnits()[0]!, raw = await session.getSource({ sourceUnitKey: unit.sourceUnitKey, mode: 'low-level-js' });
        const readable = await session.getSource({ sourceUnitKey: unit.sourceUnitKey });
        assert.equal(readable.view.syntax, 'valid');
        assert.equal(readable.view.coverage.counts.generated, unit.functionCount);
        for (const fn of raw.result.functions) for (const span of fn.operationSpans) assert.equal(span.parentSpanId, fn.functionSpan?.spanId);
        const code = (name: string) => {
          const fn = readable.view.functions.find(value => value.displayName === name), range = fn?.bodyRange;
          assert.ok(range, name);
          return readable.view.text.slice(range.start, range.end);
        };
        assert.doesNotMatch(code('loopCatch'), /__ark_dispatchState/);
        assert.equal([...code('loopCatch').matchAll(/\bcatch\s*\(/g)].length, 1);
        assert.equal([...code('nestedCatch').matchAll(/\bcatch\s*\(/g)].length, 2);
        assert.match(code('cleanup'), /\bfinally\s*\{/);
        assert.doesNotMatch(code('completion'), /\bfinally\s*\{/);
        const cells = names.map(name => {
          const slot = raw.result.moduleBindings!.exports.find(value => value.exportedName === name)!.localCellIndex;
          return `${name}:__ark_loadLocalModule(${JSON.stringify(unit.moduleName)},${slot})`;
        });
        const low = runInNewContext(raw.view.text + '\nObject.values(__ark_entryFunctions).forEach(fn=>fn());\n({' + cells.join(',') + '})', {}, { timeout: 1000 });
        const restored = api(raw.view.text + '\n' + sourceScript(readable.view.text));
        for (const [label, candidate] of [['original', original], ['low-level', low], ['readable', restored]] as const) {
          const marker = {}, cleanupError = {};
          for (const failAt of [0, 1, -1]) {
            const run = (value: typeof original) => {
              const events: string[] = [];
              const total = value.loopCatch(2, (i: number) => events.push(`head:${i}`), (i: number, j: number) => {
                events.push(`work:${i}:${j}`); if (i === 1 && j === failAt) throw marker; return j + 1;
              }, (error: unknown) => { assert.equal(error, marker); events.push('caught'); }, (i: number) => events.push(`tail:${i}`));
              return { total, events };
            };
            assert.deepEqual(run(candidate), run(original), `${label}/${failAt}`);
          }
          assert.throws(() => candidate.loopCatch(1, () => { throw marker; }, () => 0, () => assert.fail(), () => assert.fail()), error => error === marker);
          assert.throws(() => candidate.loopCatch(1, () => {}, () => { throw marker; }, () => { throw cleanupError; }, () => assert.fail()), error => error === cleanupError);
          assert.throws(() => candidate.loopCatch(1, () => {}, () => 0, () => assert.fail(), () => { throw marker; }), error => error === marker);
          const nested: string[] = [];
          assert.equal(candidate.nestedCatch(() => { nested.push('work'); throw marker; }, (error: unknown) => {
            assert.equal(error, marker); nested.push('inner'); throw cleanupError;
          }, (error: unknown) => { assert.equal(error, cleanupError); nested.push('outer'); return 5; }), 5);
          assert.deepEqual(nested, ['work', 'inner', 'outer']);
          for (const method of ['cleanup', 'completion', 'asyncCompletion']) for (const bodyThrows of [false, true]) {
            for (const cleanupMode of ['normal', 'override', 'throw']) {
              const events: string[] = [];
              const work = () => { events.push('work'); if (bodyThrows) throw marker; return 7; };
              const finish = () => { events.push('finish'); if (cleanupMode === 'throw') throw cleanupError; return cleanupMode === 'override' ? 9 : undefined; };
              const run = async () => candidate[method](method === 'asyncCompletion' ? async () => work() : work,
                method === 'asyncCompletion' ? async () => finish() : finish);
              if (cleanupMode === 'throw') await assert.rejects(run, error => error === cleanupError);
              else if (bodyThrows && (method === 'cleanup' || cleanupMode !== 'override')) await assert.rejects(run, error => error === marker);
              else assert.equal(await run(), method === 'cleanup' ? undefined : cleanupMode === 'override' ? 9 : 7);
              // These SDK outputs put the return path's inlined cleanup inside the protected range.
              // The bytecode takes the exceptional cleanup path again if that first copy throws.
              const repeated = label !== 'original' && method !== 'cleanup' && !bodyThrows && cleanupMode === 'throw';
              assert.deepEqual(events, repeated ? ['work', 'finish', 'finish'] : ['work', 'finish'], `${fixture.id}/${label}/${method}`);
            }
          }
          const loop: string[] = [];
          candidate.loopCompletion(4, (i: number) => { loop.push(`work:${i}`); return i === 0 ? 'continue' : i === 2 ? 'break' : 'next'; },
            (i: number) => loop.push(`finish:${i}`), (i: number) => loop.push(`tail:${i}`));
          assert.deepEqual(loop, ['work:0', 'finish:0', 'work:1', 'finish:1', 'tail:1', 'work:2', 'finish:2']);
          for (const mode of ['break', 'done', 'visit', 'next', 'getter', 'close', 'primitive', 'visit+close']) {
            const run = (value: typeof original) => {
              const events: string[] = []; let steps = 0;
              const iterator = { next() { events.push('next'); if (mode === 'next') throw marker; return { done: steps++ > 0, value: 4 }; },
                get return() { events.push('return:get'); if (mode === 'getter') throw cleanupError; return function(this: unknown) {
                  assert.equal(this, iterator); events.push('return:call'); if (mode.includes('close')) throw cleanupError;
                  return mode === 'primitive' ? 2 : {};
                }; } };
              const iterable = { [Symbol.iterator]() { events.push('iterator'); return iterator; } };
              let outcome = 'return';
              try { value.iterate(iterable, (item: number) => { events.push(`visit:${item}`); if (mode.startsWith('visit')) throw marker; return mode === 'done'; }); }
              catch (error) { outcome = error === marker ? 'body' : error === cleanupError ? 'close' : (error as Error).name; }
              return { outcome, events };
            };
            assert.deepEqual(run(candidate), run(original), `${label}/iterator/${mode}`);
          }
          for (const seed of ['4', 5n, { valueOf() { return 4; } }]) {
            const [inc, postDec, read, dec] = candidate.updates(seed);
            const big = typeof seed === 'bigint';
            assert.deepEqual([inc(), postDec(), read(), dec()], big ? [6n, 6n, 5n, 4n] : [5, 5, 4, 3]);
          }
          let conversions = 0;
          const [, postDec, afterDec] = candidate.updates({ valueOf() { conversions++; return 4; } });
          assert.equal(postDec(), 4);
          assert.equal(afterDec(), 3);
          assert.equal(conversions, 1);
          const [badIncrement, , read] = candidate.updates({ valueOf() { throw marker; } });
          const saved = read();
          assert.throws(badIncrement, error => error === marker);
          assert.equal(read(), saved);
          assert.equal(candidate.numeric('4'), 4);
          assert.throws(() => candidate.numeric(4n), error => (error as Error).name === 'TypeError');
        }
      } finally { await session.close(); }
    }
  } finally { await rm(temp, { recursive: true, force: true }); }
});
