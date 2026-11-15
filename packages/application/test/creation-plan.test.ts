import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { ReadableScopePlan } from '@arkreverse/source';
import { HeadlessProjectSession, LightweightProjectPreparationService, ProjectService } from '../src/index.js';
import { sourceScript } from './source-script-helper.js';

test('creation plans preserve accessor dispatch, static ownership, recursion and shared function identity', async t => {
  const root = fileURLToPath(new URL('../../../../', import.meta.url));
  const workerPath = join(root, 'build/dev/native/arkr-raw-inspect');
  try { await access(workerPath); } catch { t.skip('Native worker unavailable'); return; }
  const manifest = JSON.parse(await readFile(join(root, 'fixtures/creation-d1/compiled.json'), 'utf8'));
  const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
  const source = await readFile(join(root, manifest.source), 'utf8');
  assert.equal(hash(source), manifest.sourceSha256);
  for (const input of manifest.additionalSources) assert.equal(hash(await readFile(join(root, input.path))), input.sha256);
  const temporary = await mkdtemp(join(tmpdir(), 'arkreverse-creation-d1-'));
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
        const unit = session.sourceUnits()[0]!;
        const dynamic = fixture.id.startsWith('dynamic');
        const low = await session.getSource({ sourceUnitKey: unit.sourceUnitKey, mode: 'low-level-js' });
        const inferScopes = ReadableScopePlan.build;
        // Prove the production consumer bypasses helper-call inference, rather
        // than trusting only a self-reported strategy name.
        if (!dynamic) ReadableScopePlan.build = () => { throw Error('Legacy scope inference must not run'); };
        const readable = await session.getSource({ sourceUnitKey: unit.sourceUnitKey })
          .finally(() => { ReadableScopePlan.build = inferScopes; });
        assert.equal(readable.view.syntax, 'valid');
        assert.equal(readable.view.coverage.counts.generated, unit.functionCount);
        assert.doesNotMatch(readable.view.text, /__ark_creation_/);
        const apiNames = dynamic ? 'dynamicReplacement,classReplacement' : 'Accessors,Ordinary,recursiveAndShared';
        const original = runInNewContext((await readFile(join(root, fixture.source), 'utf8')).replace(/^export /gm, '') + `\n({${apiNames}})`);
        const api = runInNewContext(low.view.text + '\n' + sourceScript(readable.view.text) +
          `\nfunc_main_0();({${apiNames}})`, { __ark_env: null }, { timeout: 1000 });
        if (dynamic) {
          assert.equal(readable.result.readableSource?.organization?.strategy, 'creation-plan');
          assert.match(readable.view.text, /__ark_objectFromBuffer\(/, 'dynamic creation stays local to the runtime path');
          for (const candidate of [original, api]) {
            const observations: number[] = [], target = {};
            assert.equal(candidate.dynamicReplacement(target, (value: number) => observations.push(value)), 8);
            assert.deepEqual(observations, [1]);
            assert.equal(Object.getOwnPropertyDescriptor(target, 'amount')!.get, undefined);
            const classReads: number[] = [];
            assert.equal(candidate.classReplacement((value: number) => classReads.push(value)), 9);
            assert.deepEqual(classReads, [2]);
          }
          continue;
        }
        assert.equal(readable.result.readableSource?.organization?.strategy, 'creation-plan',
          JSON.stringify(readable.result.readableSource?.organization));
        assert.equal(readable.result.readableSource?.organization?.scopeHelperInference, false);
        assert.doesNotMatch(readable.view.text, /__ark_create(?:Class|Closure|Method)\(/);
        assert.match(readable.view.text, /static get limit\(/);
        assert.match(readable.view.text, /static set limit\(/);
        for (const candidate of [original, api]) {
          const instance = new candidate.Accessors(3);
          assert.equal(instance.amount, 3); instance.amount = 7;
          assert.equal(instance.amount, 7); assert.equal(instance.regular(), 8);
          candidate.Accessors.limit = 12; assert.equal(candidate.Accessors.limit, 12);
          assert.equal(candidate.Accessors.compute(3), 5);
          assert.equal(Object.getOwnPropertyDescriptor(candidate.Accessors.prototype, 'regular')!.enumerable, false);
          assert.equal(Object.getOwnPropertyDescriptor(candidate.Accessors, 'compute')!.enumerable, false);
          assert.equal(new candidate.Ordinary().amount(), 19);
          for (const [owner, name] of [[candidate.Accessors.prototype, 'amount'], [candidate.Accessors, 'limit']] as const) {
            const descriptor = Object.getOwnPropertyDescriptor(owner, name)!;
            assert.equal(typeof descriptor.get, 'function'); assert.equal(typeof descriptor.set, 'function');
            assert.equal(descriptor.enumerable, false);
          }
          const [first, second] = candidate.recursiveAndShared(), [other] = candidate.recursiveAndShared();
          assert.equal(first, second); assert.notEqual(first, other); assert.equal(first(4), 4);
        }
        const members = unit.classes.flatMap(cls => cls.methods).filter(fn => ['getter', 'setter'].includes(fn.memberKind));
        assert.equal(members.length, 4);
        for (const member of members) {
          assert.equal(readable.view.functions.find(fn => fn.entityKey === member.entityKey)?.scope?.creationSites[0]?.kind, 'method');
          const definition = readable.view.symbols.find(symbol => symbol.role === 'definition' &&
            symbol.target.resolution === 'exact' && symbol.target.entityKey === member.entityKey)!;
          assert.ok(definition, 'each accessor keeps its distinct entity');
          const resolved = await session.navigation.resolve({ sourceUnitKey: unit.sourceUnitKey,
            sourceId: readable.view.sourceId, offset: definition.range.start });
          assert.deepEqual(resolved.target, { resolution: 'exact', entityKey: member.entityKey });
          const located = await session.navigation.locate(member.entityKey);
          assert.equal(located[0]?.range?.start, definition.range.start);
        }
        const nested = readable.view.functions.filter(fn => fn.scope?.placement === 'nested');
        assert.ok(nested.length > 0);
        for (const child of nested) {
          const parent = readable.view.functions.find(fn => fn.entityKey === child.scope!.parentEntityKey)!;
          assert.ok(child.bodyRange!.start > parent.bodyRange!.start && child.bodyRange!.end < parent.bodyRange!.end);
        }
        assert.ok(readable.view.origins.some(origin => origin.precision === 'region'));
      } finally { await session.close(); }
    }
  } finally { await rm(temporary, { recursive: true, force: true }); }
});
