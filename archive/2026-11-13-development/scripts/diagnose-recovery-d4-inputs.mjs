import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import * as abc from '../packages/abckit/dist/src/index.js';
import { executeControlledRaw } from '../packages/application/dist/test/raw-execution-helper.js';

// Controlled inputs only: no application import/export, CFG/SSA or JS generation.
const destination = 'benchmarks/baselines/2026-11-12-recovery-d4-input-diagnosis.json';
assert.ok(process.argv.slice(2).every(arg => arg === '--update'));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const manifest = JSON.parse(await readFile('fixtures/recovery-d4/compiled.json'));
const temporary = await mkdtemp(join(tmpdir(), 'arkreverse-d4-input-'));
const records = [];
try {
  for (const fixture of manifest.fixtures) {
    const bytes = Buffer.from(fixture.base64, 'base64');
    assert.equal(hash(bytes), fixture.sha256);
    const inputPath = join(temporary, fixture.id + '.abc');
    await writeFile(inputPath, bytes);
    const session = await abc.AbcRandomAccessSession.open(inputPath, { workerPath: 'build/dev/native/arkr-raw-inspect' });
    try {
      const source = (await readFile(fixture.source, 'utf8')).replace(/^export /gm, '');
      const original = runInNewContext(source + '\n({nested,finalizers})');
      for (const record of (await session.readRecordCatalogPage({})).records) for (const method of record.methods) {
        const name = ['nested', 'finalizers'].find(name => method.name.endsWith('#' + name));
        if (!name) continue;
        const loaded = await session.readFunction(method.entityKey);
        const parent = abc.createEntityKey({ artifactId: session.artifactId, formatNamespace: session.formatNamespace,
          entityKind: 'class', rawEntityId: method.recordEntityId });
        const raw = abc.toRawSnapshotFunction(loaded.function, parent);
        const invoke = (implementation, fail = 'inner', mode = true) => {
          const events = [], marker = {};
          const args = name === 'nested' ? [[1,2], [1,2,3], (a,b) => events.push([a,b])] :
            [s => { events.push(s); if (s === fail) throw marker; return 3; }, mode];
          let result;
          try { result = implementation(args); if (Array.isArray(result)) result = Array.from(result); }
          catch (error) { result = error === marker ? 'marker' : error.name; }
          return { events, result };
        };
        const trace = [];
        const observed = invoke(args => executeControlledRaw(raw, loaded.referencedStrings, args, trace));
        const intended = invoke(args => original[name](...args));
        assert.notDeepEqual(observed, intended);
        let cause;
        if (name === 'nested') {
          const next = trace.find(step => step.mnemonic === 'callthis0').accumulator;
          const overwrite = trace.find(step => step.mnemonic === 'sta' && step.accumulator === undefined && step.registers[0]?.[1] === next);
          const failure = trace.find(step => step.mnemonic === 'callthis0' && step.accumulator === undefined);
          assert.ok(overwrite && failure);
          cause = { overwrittenNextPc: overwrite.pc, savedRegister: overwrite.registers[0][0], failingCallPc: failure.pc };
        } else {
          const calls = trace.filter(step => step.mnemonic === 'callarg1' && step.handlerPc !== undefined);
          assert.equal(calls.length, 2);
          cause = { throwingCleanupCalls: calls.map(step => ({ pc: step.pc, handlerPc: step.handlerPc, argument: step.registers[0][1] })) };
        }
        const paths = name === 'finalizers' ? [false,true].flatMap(mode => ['none','body','return','tail','inner','outer'].map(fail =>
          ({ mode, fail, source: invoke(args => original[name](...args), fail, mode),
            direct: invoke(args => executeControlledRaw(raw, loaded.referencedStrings, args), fail, mode) }))) : undefined;
        records.push({ fixture: fixture.id, artifactHash: fixture.sha256, name, instructionBytesHash: hash(Buffer.from(raw.code.bytesBase64, 'base64')),
          registers: raw.code.numVregs, exceptionTable: raw.exceptions, source: intended, direct: observed, cause,
          ...(paths ? { paths } : {}) });
      }
    } finally { await session.close(); }
  }
} finally { await rm(temporary, { recursive: true, force: true }); }
assert.equal(records.length, 4);
const diagnosis = { schemaVersion: 1, kind: 'recovery-d4-input-diagnosis', date: '2026-11-12',
  classification: 'source-disagreement-reproduced-before-cfg', officialVmExecuted: false,
  method: 'Bounded direct register execution; original PC, register operands and ordered catch table; no CFG, SSA, recovery or generated JS.',
  references: [
    'https://github.com/openharmony/arkcompiler_ets_runtime/blob/master/ecmascript/interpreter/interpreter-inl.cpp',
    'https://github.com/openharmony/arkcompiler_ets_runtime/blob/master/ecmascript/method.cpp',
  ],
  limits: 'The stepper covers only instructions in these controlled functions. Official runtime execution remains an independent follow-up; these artifacts cannot establish source-equivalent native syntax recovery.',
  records };
if (process.argv.includes('--update')) await writeFile(destination, JSON.stringify(diagnosis, null, 2) + '\n');
else assert.deepEqual(diagnosis, JSON.parse(await readFile(destination, 'utf8')));
console.log(JSON.stringify({ records: records.length, classification: diagnosis.classification, destination }));
