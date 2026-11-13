import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const workspace = fileURLToPath(new URL('../', import.meta.url));
const completions = process.argv.includes('--completions');
const heldout = process.argv.includes('--heldout');
const asyncProtected = process.argv.includes('--async-protected');
const sources = [asyncProtected ? 'fixtures/async-protected/control.js' : heldout ? 'fixtures/recovery-d6/combinations.js' : completions ? 'fixtures/recovery-d4/completions.js' : 'fixtures/recovery-d4/control.js'];
const destination = join(workspace, asyncProtected ? 'fixtures/async-protected/compiled.json' : heldout ? 'fixtures/recovery-d6/compiled.json' : completions ? 'fixtures/recovery-d4/completions.compiled.json' : 'fixtures/recovery-d4/compiled.json');
const compiler = process.env.ARKREVERSE_ES2ABC ??
  '/Applications/DevEco-Studio.app/Contents/sdk/default/openharmony/ets/build-tools/ets-loader/bin/ark/build-mac/bin/es2abc';
const update = process.argv.includes('--update');
if (process.argv.slice(2).some(arg => !['--update','--completions','--heldout','--async-protected'].includes(arg)))
  throw new Error('Usage: build-control-flow-fixtures.mjs [--update] [--completions|--heldout|--async-protected]');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const temporary = await mkdtemp(join(tmpdir(), 'arkreverse-d4-compile-'));
try {
  const fixtures = [];
  for (const source of sources) for (const debug of [false, true]) {
    const id = source.split('/').at(-1).replace('.js', '') + (debug ? '-debug' : '-release'), output = join(temporary, `${id}.abc`);
    const args = ['--module', '--merge-abc', '--target-api-version=18',
      ...(debug ? ['--debug-info'] : []), `--output=${output}`, source];
    execFileSync(compiler, args, { cwd: workspace, timeout: 30_000, stdio: 'pipe' });
    const bytes = await readFile(output), version = [...bytes.subarray(12, 16)].join('.');
    assert.equal(version, '13.0.1.0');
    fixtures.push({ id, source, abcVersion: version,
      args: args.map(arg => arg.startsWith('--output=') ? `--output=${id}.abc` : arg),
      sha256: hash(bytes), base64: bytes.toString('base64') });
  }
  const manifest = { schemaVersion: 1, kind: asyncProtected ? 'async-protected-controlled-fixtures' : heldout ? 'recovery-d6-controlled-fixtures' : 'recovery-d4-controlled-fixtures',
    sources: await Promise.all(sources.map(async path => ({ path, sha256: hash(await readFile(join(workspace,path))) }))),
    compiler: { producer: 'Official DevEco Studio SDK es2abc, macOS arm64', sha256: hash(await readFile(compiler)) }, fixtures };
  if (update) await writeFile(destination, JSON.stringify(manifest, null, 2) + '\n');
  else assert.deepEqual(manifest, JSON.parse(await readFile(destination, 'utf8')));
  console.log(`${update ? 'Recorded' : 'Verified'} ${fixtures.length} release/debug controlled fixtures`);
} finally { await rm(temporary, { recursive: true, force: true }); }
