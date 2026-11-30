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

test('M2/M3 official release/debug ABC preserve nested transfers, repeated effects, shared tails, capture instances and derived construction', async t => {
  const workspace = fileURLToPath(new URL('../../../../', import.meta.url)), workerPath = join(workspace, 'build/dev/native/arkr-raw-inspect');
  try { await access(workerPath); } catch { t.skip('Native worker unavailable'); return; }
  const manifest = JSON.parse(await readFile(join(workspace, 'fixtures/readable-regions/compiled.json'), 'utf8'));
  const source = await readFile(join(workspace, manifest.source), 'utf8');
  const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
  assert.equal(hash(source), manifest.sourceSha256);
  const names = ['nested', 'repeated', 'sequential', 'bottom', 'tails', 'branchCapture', 'loopCapture', 'sharedCapture', 'Parent', 'Derived'];
  const original = runInNewContext(source.replace(/^export /gm, '') + '\n({' + names.join(',') + '})');
  const temporary = await mkdtemp(join(tmpdir(), 'arkreverse-readable-regions-'));
  try { for (const fixture of manifest.fixtures) {
    const bytes = Buffer.from(fixture.base64, 'base64'); assert.equal(hash(bytes), fixture.sha256);
    const inputPath = join(temporary, fixture.id + '.abc'), projectPath = join(temporary, fixture.id + '.arkr'); await writeFile(inputPath, bytes);
    const project = await ProjectService.create(projectPath);
    try { await new LightweightProjectPreparationService(project).prepare({ inputPath, workerPath }); } finally { await project.close(); }
    const session = await HeadlessProjectSession.open(projectPath, { readOnly: true, workerPath });
    try {
      const unit = session.sourceUnits()[0]!, raw = await session.getSource({ sourceUnitKey: unit.sourceUnitKey, mode: 'low-level-js' });
      const readable = await session.getSource({ sourceUnitKey: unit.sourceUnitKey });
      assert.equal(readable.view.syntax, 'valid'); assert.equal(readable.view.coverage.counts.generated, unit.functionCount);
      assert.ok(readable.view.functions.every(fn => fn.bodyRange !== null));
      for (const fn of raw.result.functions) for (const span of fn.operationSpans) {
        assert.equal(span.parentSpanId, fn.functionSpan?.spanId);
      }
      assert.match(readable.view.text, /class Derived extends Parent/); assert.match(readable.view.text, /super\(\.\.\./);
      assert.ok(readable.view.text.indexOf('class Parent') < readable.view.text.indexOf('class Derived'));
      assert.match(readable.view.text, /function func_main_0\(/);
      const exports = raw.result.moduleBindings!.exports;
      const cells = names.map(name => { const item = exports.find(e => e.exportedName === name)!;
        return JSON.stringify(name) + ':__ark_loadLocalModule(' + JSON.stringify(unit.moduleName) + ',' + item.localCellIndex + ')'; });
      const low = runInNewContext(raw.view.text + '\nObject.values(__ark_entryFunctions).forEach(fn=>fn());\n({' + cells.join(',') + '})', {}, { timeout: 1000 });
      const restored = runInNewContext(raw.view.text + '\n' + sourceScript(readable.view.text) + '\n({' + names.join(',') + '})', { __ark_env: null }, { timeout: 1000 });
      for (const candidate of [original, low, restored]) {
        for (const mode of ['none', 'outer', 'inner', 'skip', 'stop']) {
          const trace: string[] = [], expected: string[] = [];
          const choose = (events: string[]) => (i: number, j: number) => { events.push(`${i}:${j}`); return (i + j) % 3 === 1 ? mode : 'none'; };
          const reference = original.nested(4, choose(expected));
          assert.equal(candidate.nested(4, choose(trace)), reference); assert.deepEqual(trace, expected);
        }
        const events: string[] = []; let tests = 0;
        assert.equal(candidate.repeated(() => { events.push('test'); return tests++ < 3; }, (i: number) => events.push(`visit:${i}`)), 3);
        assert.deepEqual(events, ['test', 'visit:0', 'test', 'visit:1', 'test', 'visit:2', 'test']);
        tests = 0; let other = 0;
        assert.equal(candidate.sequential(() => tests++ < 2, () => other++ < 3), 8); assert.equal(tests, 3); assert.equal(other, 4);
        tests = 0; events.length = 0; assert.equal(candidate.bottom(() => tests++ < 2, (i: number) => events.push(String(i))), 3);
        assert.deepEqual(events, ['0', '1', '2']);
        for (const input of [-1, 0, 4, 9]) {
          events.length = 0; const expected: string[] = [];
          assert.equal(candidate.tails(input, (v: string) => { events.push(v); return v; }), original.tails(input, (v: string) => { expected.push(v); return v; }));
          assert.deepEqual(events, expected);
        }
        const marker = {};
        assert.throws(() => candidate.repeated(() => { throw marker; }, () => assert.fail()), error => error === marker);
        assert.throws(() => candidate.nested(3, () => { throw marker; }), error => error === marker);
        assert.equal(candidate.branchCapture(false, 7), null);
        const first = candidate.branchCapture(true, 4), second = candidate.branchCapture(true, 20);
        assert.equal(first(1), 5); assert.equal(second(2), 22); assert.equal(first(1), 6);
        const loops = candidate.loopCapture(3); assert.notEqual(loops[0], loops[1]);
        assert.equal(loops[0](5), 5); assert.equal(loops[1](5), 6); assert.equal(loops[0](1), 6); assert.equal(loops[2](2), 4);
        const shared = candidate.sharedCapture(3); assert.notEqual(shared[0], shared[1]);
        assert.equal(shared[0](2), 2); assert.equal(shared[1](3), 5); assert.equal(shared[2](1), 6);
        for (const args of [[], [1], [1, undefined, 3], ['replace', 5, 8]]) {
          const object = Reflect.construct(candidate.Derived, args); assert.equal(JSON.stringify(object.values), JSON.stringify(args)); assert.equal(object.ready, true);
          assert.equal(object.replaced, args[0] === 'replace' ? true : undefined);
          class Grandchild extends candidate.Derived {}
          const child = Reflect.construct(Grandchild, args); assert.equal(child.ready, true);
          if (args[0] !== 'replace') assert.equal(Object.getPrototypeOf(child), Grandchild.prototype);
        }
        assert.throws(() => new candidate.Derived('throw', marker), error => error === marker);
      }
    } finally { await session.close(); }
  } } finally { await rm(temporary, { recursive: true, force: true }); }
});
