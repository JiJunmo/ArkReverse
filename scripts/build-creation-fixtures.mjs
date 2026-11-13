import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const workspace = fileURLToPath(new URL('../', import.meta.url));
const source = 'fixtures/creation-d1/source.js';
const dynamicSource = 'fixtures/creation-d1/dynamic.js';
const destination = join(workspace, 'fixtures/creation-d1/compiled.json');
const compiler = process.env.ARKREVERSE_ES2ABC ??
  '/Applications/DevEco-Studio.app/Contents/sdk/default/openharmony/ets/build-tools/ets-loader/bin/ark/build-mac/bin/es2abc';
const update = process.argv.includes('--update');
if (process.argv.slice(2).some(arg => arg !== '--update'))
  throw new Error('Usage: build-creation-fixtures.mjs [--update]');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const temporary = await mkdtemp(join(tmpdir(), 'arkreverse-creation-d1-compile-'));
try {
  const fixtures = [];
  for (const input of [source, dynamicSource]) for (const debug of [false, true]) {
    const id = `${input === source ? 'module' : 'dynamic'}-${debug ? 'debug' : 'release'}`, output = join(temporary, `${id}.abc`);
    const args = ['--module', '--merge-abc', '--target-api-version=18',
      ...(debug ? ['--debug-info'] : []), `--output=${output}`, input];
    execFileSync(compiler, args, { cwd: workspace, timeout: 30_000, stdio: 'pipe' });
    const bytes = await readFile(output), version = [...bytes.subarray(12, 16)].join('.');
    assert.equal(version, '13.0.1.0');
    fixtures.push({ id, source: input, abcVersion: version,
      args: args.map(arg => arg.startsWith('--output=') ? `--output=${id}.abc` : arg),
      sha256: hash(bytes), base64: bytes.toString('base64') });
  }
  const manifest = { schemaVersion: 1, kind: 'creation-d1-controlled-fixtures', source,
    sourceSha256: hash(await readFile(join(workspace, source))),
    additionalSources: [{ path: dynamicSource, sha256: hash(await readFile(join(workspace, dynamicSource))) }],
    compiler: { producer: 'Official DevEco Studio SDK es2abc, macOS arm64', sha256: hash(await readFile(compiler)) }, fixtures };
  if (update) await writeFile(destination, JSON.stringify(manifest, null, 2) + '\n');
  else assert.deepEqual(manifest, JSON.parse(await readFile(destination, 'utf8')));
  console.log(`${update ? 'Recorded' : 'Verified'} ${fixtures.length} release/debug creation D1 fixtures`);
} finally { await rm(temporary, { recursive: true, force: true }); }
