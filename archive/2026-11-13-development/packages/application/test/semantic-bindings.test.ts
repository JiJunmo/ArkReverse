import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { HeadlessProjectSession, LightweightProjectPreparationService, ProjectService } from '../src/index.js';
import { sourceScript } from './source-script-helper.js';

test('semantic AST keeps early-read errors, write-only captures and invocation-local state', async t => {
  const root = new URL('../../../../', import.meta.url).pathname;
  const workerPath = join(root, 'build/dev/native/arkr-raw-inspect');
  try { await access(workerPath); } catch { t.skip('Native worker unavailable'); return; }
  const manifest = JSON.parse(await readFile(join(root, 'fixtures/bindings/compiled.json'), 'utf8'));
  const source = await readFile(join(root, manifest.source), 'utf8');
  const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
  assert.equal(hash(source), manifest.sourceSha256);
  const original = runInNewContext(source.replace(/^export /gm, '') + '\n({early,writers,Example})');
  const temporary = await mkdtemp(join(tmpdir(), 'arkreverse-bindings-'));
  try {
    for (const fixture of manifest.fixtures) {
      const bytes = Buffer.from(fixture.base64, 'base64'); assert.equal(hash(bytes), fixture.sha256);
      const inputPath = join(temporary, fixture.id + '.abc'), path = join(temporary, fixture.id + '.arkr');
      await writeFile(inputPath, bytes);
      const project = await ProjectService.create(path);
      try { await new LightweightProjectPreparationService(project).prepare({ inputPath, workerPath }); }
      finally { await project.close(); }
      const session = await HeadlessProjectSession.open(path, { readOnly: true, workerPath });
      try {
        const sourceUnitKey = session.sourceUnits()[0]!.sourceUnitKey;
        const low = await session.getSource({ sourceUnitKey, mode: 'low-level-js' });
        const readable = await session.getSource({ sourceUnitKey });
        assert.equal(readable.result.generation?.engine, 'semantic-bindings-v1');
        assert.equal(readable.result.readableSource?.metrics.inputParses, 0);
        assert.ok(readable.result.generation!.resolvedReads > 0);
        assert.equal(readable.view.syntax, 'valid');
        assert.equal(readable.view.coverage.counts.generated, readable.view.coverage.totalFunctions);
        const regions = readable.view.origins.filter(origin => origin.precision === 'region');
        assert.ok(regions.length > 0, 'readable AST must expose real regional instruction origins');
        assert.ok(readable.result.readableSource?.operationRanges?.some(range => range.cellIds.length > 0),
          'captured cells must retain their identity through readable rewrites');
        for (const origin of regions) if ('range' in origin) for (const location of origin.locations) {
          const owner = readable.view.functions.find(fn => fn.entityKey === location.functionEntityKey)!;
          assert.ok(owner.bodyRange && origin.range.start >= owner.bodyRange.start && origin.range.end <= owner.bodyRange.end);
          assert.ok(low.view.origins.some(item => 'range' in item && item.locations.some(raw =>
            raw.functionEntityKey === location.functionEntityKey && raw.startPc === location.startPc && raw.endPcExclusive === location.endPcExclusive)));
        }
        const origin = regions.find(item => 'range' in item)!;
        if ('range' in origin) {
          const location = origin.locations[0]!;
          const located = await session.navigation.locate(location.functionEntityKey, 'readable-js', location.startPc);
          assert.equal(located[0]?.precision, 'region');
        }
        const api = runInNewContext(low.view.text + '\n' + sourceScript(readable.view.text) +
          '\nfunc_main_0();({early,writers,Example})', { __ark_env: null }, { timeout: 1000 });
        for (const candidate of [original, api]) {
          assert.throws(() => candidate.early(true), error => (error as Error).name === 'ReferenceError');
          assert.equal(candidate.early(false)(), 8);
          const [write, read] = candidate.writers(3), [otherWrite, otherRead] = candidate.writers(10);
          assert.equal(read(), 3); assert.equal(write(6), undefined); assert.equal(read(), 6);
          assert.equal(otherRead(), 10); otherWrite(12); assert.equal(otherRead(), 12); assert.equal(read(), 6);
          assert.equal(new candidate.Example().tag(), 'BindingsFixture');
        }
      } finally { await session.close(); }
    }
  } finally { await rm(temporary, { recursive: true, force: true }); }
});
