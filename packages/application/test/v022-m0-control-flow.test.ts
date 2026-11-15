import {sourceScript} from './source-script-helper.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import type { ViewedSource } from '../src/source-view-service.js';
import { HeadlessProjectSession, LightweightProjectPreparationService, ProjectService, recoveryGapReport } from '../src/index.js';

for (const fixture of ['basic-control-flow.abc']) {
  test(`M0 real raw loop preserves entry, exit and coercion in both JS views: ${fixture}`, async context => {
    const workspace = fileURLToPath(new URL('../../../../', import.meta.url));
    const worker = join(workspace, 'build/dev/native/arkr-raw-inspect');
    try { await access(worker); } catch { context.skip('Pinned ABC/native worker unavailable'); return; }
    const pinned = JSON.parse(await readFile(join(workspace, 'fixtures/v022-m0/compiled.json'), 'utf8'));
    const original = await readFile(join(workspace, pinned.source), 'utf8');
    const bytes = Buffer.from(pinned.base64, 'base64');
    const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
    assert.equal(sha(original), pinned.sourceSha256);
    assert.equal(sha(bytes), pinned.abcSha256);
    assert.equal([...bytes.subarray(12, 16)].join('.'), pinned.abcVersion);
    const temporary = await mkdtemp(join(tmpdir(), 'arkreverse-m0-loop-'));
    const input = join(temporary, fixture);
    await writeFile(input, bytes);
    let session: HeadlessProjectSession | undefined;
    try {
      const project = await ProjectService.create(join(temporary, 'fixture.arkr'));
      try { await new LightweightProjectPreparationService(project).prepare({ inputPath: input, workerPath: worker }); }
      finally { await project.close(); }
      session = await HeadlessProjectSession.open(join(temporary, 'fixture.arkr'), { readOnly: true, workerPath: worker });
      const unit = session.sourceUnits()[0]!;
      for (const mode of ['low-level-js', 'readable-js'] as const) {
        const result: ViewedSource = await session.getSource({ sourceUnitKey: unit.sourceUnitKey, mode });
        const fn = result.result.functions.find(fn => fn.displayName.includes('sum'))!;
        assert.equal(fn.status, 'emitted', fn.reasons.join('; '));
        if (mode === 'readable-js') {
          const diagnostic = (message: string) => ({code:'SOURCE_STRUCTURE_UNSUPPORTED', category:'structure' as const,
            stage:'recovery' as const, severity:'warning' as const, message, functionEntityKey:null, location:null});
          const base = result.view.functions[0]!;
          const functions = [
            {...base, entityKey:'root', state:'unsupported' as const, bodyRange:null,
              diagnostics:[diagnostic('Literal buffer root is unavailable: Literal tag METHOD has no reviewed source mapping.')]},
            {...base, entityKey:'dependent', state:'unsupported' as const, bodyRange:null,
              diagnostics:[diagnostic('Referenced function body root cannot be emitted.')]},
            {...base, entityKey:'mixed', state:'unsupported' as const, bodyRange:null,
              diagnostics:[diagnostic('Referenced function body outside-panel cannot be emitted.'), diagnostic('Block mixed has more than one exception handler.')]},
          ];
          const report = recoveryGapReport([{...result.view, functions}, {...result.view, functions}], 2);
          assert.equal(report.coverage.uniqueFunctions, 3);
          assert.equal(report.coverage.complete, false);
          assert.equal(report.ranked.find(x=>x.id==='literal-buffer-context')?.affectedFunctions, 1);
          assert.deepEqual(report.blockers.items.map(x=>x.classification), ['root','dependency','mixed']);
          assert.deepEqual(report.blockers.items[1]!.dependencies, [{entityKey:'root',inspected:true}]);
          assert.deepEqual(report.blockers.items[2]!.dependencies, [{entityKey:'outside-panel',inspected:false}]);
        }
        const callee = mode === 'readable-js' ? 'sum' : fn.emittedName!;
        const call = (argument: string) => `${callee}(${mode === 'low-level-js' ? 'null, null, undefined, undefined, ' : ''}${argument})`;
        const evaluate = (source: string, expression: string) => runInNewContext(`${sourceScript(source)}\n${expression}`, {}, { timeout: 300 });
        // Positive first: the historical wrong polarity immediately returned zero;
        // zero/negative inputs would loop forever, hence VM execution is bounded.
        for (const value of ['5', '8', '2', '1', '0', '-0', '-2', 'NaN', 'undefined']) {
          assert.equal(evaluate(result.view.text, call(value)), evaluate(original, `sum(${value})`), `${fixture}/${mode}/${value}`);
        }
        const observe = (invocation: string) => `(() => { const events = []; const limit = {
          valueOf() { events.push('limit'); return 5; }
        }; const value = ${invocation}; return JSON.stringify({value,events}); })()`;
        assert.equal(evaluate(result.view.text, observe(call('limit'))), evaluate(original, observe('sum(limit)')));
        const throwing = (invocation: string) => `(() => { const marker = {}; const limit = {
          valueOf() { throw marker; }
        }; try { ${invocation}; return false; } catch(error) { return error === marker; } })()`;
        assert.equal(evaluate(result.view.text, throwing(call('limit'))), true);
      }
    } finally { await session?.close(); await rm(temporary, { recursive: true, force: true }); }
  });
}
