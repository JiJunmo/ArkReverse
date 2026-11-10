import assert from 'node:assert/strict';
import test from 'node:test';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { HeadlessProjectSession, LightweightProjectPreparationService, ProjectService } from '../src/index.js';
import { sourceScript } from './source-script-helper.js';

test('M1 official release/debug ABC preserve snapshots, effects, partial literals, captures and suspension in both views', async t => {
  const workspace = new URL('../../../../', import.meta.url).pathname;
  const workerPath = join(workspace, 'build/dev/native/arkr-raw-inspect');
  try { await access(workerPath); } catch { t.skip('Native worker unavailable'); return; }
  const manifest = JSON.parse(await readFile(join(workspace, 'fixtures/readable-values/compiled.json'), 'utf8'));
  const source = await readFile(join(workspace, manifest.source), 'utf8');
  const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
  assert.equal(hash(source), manifest.sourceSha256);
  const names = ['snapshot', 'ordered', 'literal', 'partial', 'caught', 'retained', 'captured', 'suspended', 'optional'];
  const original = runInNewContext(source.replace(/^export /gm, '') + '\n({' + names.join(',') + '})');
  const temporary = await mkdtemp(join(tmpdir(), 'arkreverse-readable-values-'));
  try { for (const fixture of manifest.fixtures) {
    const bytes = Buffer.from(fixture.base64, 'base64'); assert.equal(hash(bytes), fixture.sha256);
    const inputPath = join(temporary, fixture.id + '.abc'), projectPath = join(temporary, fixture.id + '.arkr');
    await writeFile(inputPath, bytes);
    const project = await ProjectService.create(projectPath);
    try { await new LightweightProjectPreparationService(project).prepare({ inputPath, workerPath }); }
    finally { await project.close(); }
    const session = await HeadlessProjectSession.open(projectPath, { readOnly: true, workerPath });
    try {
      const unit = session.sourceUnits()[0]!;
      const raw = await session.getSource({ sourceUnitKey: unit.sourceUnitKey, mode: 'low-level-js' });
      const readable = await session.getSource({ sourceUnitKey: unit.sourceUnitKey });
      assert.equal(readable.view.syntax, 'valid');
      assert.equal(readable.view.coverage.counts.generated, unit.functionCount,
        JSON.stringify(readable.view.functions.filter(fn => fn.state !== 'generated')));
      assert.ok(readable.view.functions.every(fn => fn.bodyRange !== null));
      const api = runInNewContext(raw.view.text + '\n' + sourceScript(readable.view.text) + '\n({' + names.join(',') + '})',
        { __ark_env: null }, { timeout: 1000 });
      const expressions = names.map(name => {
        const fn = [...unit.functions, ...unit.internalFunctions].find(fn => fn.displayName === name)!;
        const core = raw.result.functions.find(value => value.rawFunctionEntityKey === fn.entityKey)!;
        assert.ok(core.emittedName);
        return JSON.stringify(name) + ':(...args)=>' + core.emittedName + '(null,null,undefined,undefined,...args)';
      });
      const low = runInNewContext(raw.view.text + '\n({' + expressions.join(',') + '})', {}, { timeout: 1000 });
      for (const candidate of [original, low, api]) {
        const events: string[] = [];
        const object = { get method() { events.push('method'); return function(this: unknown, value: number) {
          events.push('old'); assert.equal(this, object); return value;
        }; }, get argument() { events.push('argument'); Object.defineProperty(object, 'method', { value: () => 99 }); return 7; } };
        assert.equal(candidate.snapshot(object), 7); assert.deepEqual(events, ['method', 'argument', 'old']);
        events.length = 0;
        assert.equal(candidate.ordered({ get first() { events.push('first'); return 7; },
          get second() { events.push('second'); return 7; } }, (value: boolean) => value), true);
        assert.deepEqual(events, ['first', 'second']); events.length = 0;
        const literal = candidate.literal({ get left() { events.push('left'); return 3; }, get right() { events.push('right'); return 4; } });
        assert.equal(JSON.stringify(literal), '{"left":3,"right":4}'); assert.deepEqual(events, ['left', 'right']);
        let observed: unknown; const marker = {};
        const partial = candidate.partial({ get value() { throw marker; } }, (value: unknown) => observed = value);
        assert.equal(partial, observed); assert.equal(JSON.stringify(partial), '{"left":1}');
        assert.equal(candidate.caught(() => { throw marker; }), 7);
        events.length = 0;
        assert.equal(candidate.retained({ get first() { events.push('first'); return 3; },
          get second() { events.push('second'); return 4; } }), 4);
        assert.deepEqual(events, ['first', 'second']);
        const counter = candidate.captured(5); assert.equal(counter(1), 6); assert.equal(counter(1), 7);
        const big = candidate.captured(1n); assert.equal(big(1n), 2n); assert.equal(big(1n), 3n);
        events.length = 0; events.push('before');
        assert.equal(await candidate.suspended(() => { events.push('during'); return Promise.resolve(); }, events), 1);
        await assert.rejects(candidate.suspended(() => Promise.reject(marker), events), error => error === marker);
        let calls = 0;
        assert.equal(candidate.optional(() => { calls++; return 7; }, null), undefined); assert.equal(calls, 1);
        assert.equal(candidate.optional(() => 7, (value: number) => value + 1), 8);
        assert.throws(() => candidate.optional(() => { throw marker; }, null), error => error === marker);
      }
    } finally { await session.close(); }
  } } finally { await rm(temporary, { recursive: true, force: true }); }
});
