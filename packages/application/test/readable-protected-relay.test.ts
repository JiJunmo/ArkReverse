import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { HeadlessProjectSession, LightweightProjectPreparationService, ProjectService } from '../src/index.js';
import { sourceScript } from './source-script-helper.js';

test('protected exits and nested cleanup preserve their behavior in release and debug', async t => {
  const workspace = fileURLToPath(new URL('../../../../', import.meta.url));
  const workerPath = join(workspace, 'build/dev/native/arkr-raw-inspect');
  try { await access(workerPath); } catch { t.skip('Native worker unavailable'); return; }
  const manifest = JSON.parse(await readFile(join(workspace, 'fixtures/readable-protected-relay/compiled.json'), 'utf8'));
  const source = await readFile(join(workspace, manifest.source), 'utf8');
  const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
  assert.equal(hash(source), manifest.sourceSha256);
  const names = ['writeResource', 'routeResource', 'nestedCleanup'];
  const exports = '\n({' + names.join(', ') + '})';
  const original = runInNewContext(source.replace(/^export /gm, '') + exports);
  const temp = await mkdtemp(join(tmpdir(), 'arkreverse-protected-relay-'));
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
        const unit = session.sourceUnits()[0]!;
        const raw = await session.getSource({ sourceUnitKey: unit.sourceUnitKey, mode: 'low-level-js' });
        const readable = await session.getSource({ sourceUnitKey: unit.sourceUnitKey });
        assert.equal(readable.view.syntax, 'valid');
        assert.equal(readable.view.coverage.counts.generated, unit.functionCount, JSON.stringify(readable.view.functions.filter(fn=>fn.state!=='generated')));
        assert.doesNotMatch(readable.view.text, /__ark_dispatchState/);
        const bindings = names.map(name => {
          const slot = raw.result.moduleBindings!.exports.find(value => value.exportedName === name)!.localCellIndex;
          return `${name}:__ark_loadLocalModule(${JSON.stringify(unit.moduleName)},${slot})`;
        });
        const low = runInNewContext(raw.view.text + '\nObject.values(__ark_entryFunctions).forEach(fn=>fn());\n' +
          '({' + bindings.join(', ') + '})');
        const restored = runInNewContext(raw.view.text + '\n' + sourceScript(readable.view.text) + exports, { __ark_env: null });
        const trace = (run: typeof original.writeResource, failure: string): string[] => {
          const events: string[] = [], marker = {};
          const argumentsSeen: unknown[][] = [];
          const effect = (step: string) => { events.push(step); if (step === failure) throw marker; };
          const file = { get fd() { effect('fd'); return 7; } };
          const io = {
            get mode() { effect('mode'); return { CREATE: 1, WRITE_ONLY: 2 }; },
            get open() { effect('open:get'); return function(this: unknown, path: string, flags: number) {
              argumentsSeen.push(['open', this === io, path, flags]);
              effect('open:call'); return file;
            }; },
            get write() { effect('write:get'); return function(this: unknown, fd: number, text: string) {
              argumentsSeen.push(['write', this === io, fd, text]);
              effect('write:call');
            }; },
            get close() { effect('close:get'); return function(this: unknown, target: unknown) {
              argumentsSeen.push(['close', this === io, target === file]);
              effect('close:call');
            }; },
          };
          assert.equal(run(io, 'test', 'body'), undefined);
          return [...events, JSON.stringify(argumentsSeen)];
        };
        for (const failure of ['none', 'open:get', 'open:call', 'mode', 'write:get', 'fd', 'write:call', 'close:get', 'close:call']) {
          assert.deepEqual(trace(low.writeResource, failure), trace(original.writeResource, failure), `${fixture.id}/low/${failure}`);
          assert.deepEqual(trace(restored.writeResource, failure), trace(original.writeResource, failure), `${fixture.id}/readable/${failure}`);
        }
        for (const name of ['routeResource', 'nestedCleanup']) {
          for (const [use, workThrows, recoverThrows, cleanupThrows] of [
            [false, false, false, false], [true, false, false, false], [true, true, false, false],
            [true, true, true, false], [true, false, false, true], [true, true, true, true],
          ]) {
            const run = (api: typeof original) => {
              const calls: string[] = [];
              const workError = {}, recoverError = {}, cleanupError = {};
              const work = () => { calls.push('work'); if (workThrows) throw workError; };
              const recover = (error: unknown) => {
                calls.push(error === workError ? 'recover' : 'wrong error');
                if (recoverThrows) throw recoverError;
              };
              const cleanup = () => { calls.push('cleanup'); if (cleanupThrows) throw cleanupError; };
              try {
                const result = name === 'routeResource' ? api[name](use, work, recover) : api[name](work, recover, cleanup);
                return { calls, result };
              } catch (error) {
                return { calls, thrown: error === recoverError ? 'recover' : error === cleanupError ? 'cleanup' : 'unexpected' };
              }
            };
            assert.deepEqual(run(low), run(original), `${fixture.id}/low/${name}`);
            assert.deepEqual(run(restored), run(original), `${fixture.id}/readable/${name}`);
          }
        }
      } finally { await session.close(); }
    }
  } finally { await rm(temp, { recursive: true, force: true }); }
});
