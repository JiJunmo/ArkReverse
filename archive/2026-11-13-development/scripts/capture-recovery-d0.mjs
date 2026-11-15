import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import ts from 'typescript';
import * as abc from '../packages/abckit/dist/src/index.js';
import * as recover from '../packages/recover/dist/src/index.js';
import * as sir from '../packages/sir/dist/src/index.js';
import { DecompilerSessionService, recoverCatalogContext, sourceUnitRecoverySeed } from '../packages/application/dist/src/index.js';
import { generateReadableUnit } from '../packages/application/dist/src/readable-unit-generation.js';
import { buildSourceUnitCatalog } from '../packages/source/dist/src/index.js';
import { readableMetrics } from './lib/readable-metrics.mjs';

const [abcDirectory, reportPath, privateDirectory, workerPath = 'build/dev/native/arkr-raw-inspect', manifestPath = 'benchmarks/panels/recovery-d0-inputs.json'] = process.argv.slice(2);
if (!privateDirectory) throw new Error('Usage: capture-recovery-d0.mjs <abc-directory> <report.json> <private-directory> [worker]');
const manifestBytes = await readFile(manifestPath), manifest = JSON.parse(manifestBytes);
const hash = value => createHash('sha256').update(value).digest('hex');
const fingerprints = {};

// Audit adapter: evaluate ONLY named, trusted repository function declarations.
// Reuse the exact production implementation without exporting a new core API,
// copying its name parser, or enumerating/analyzing the whole application.
async function productionFunctions(path, names, globals) {
  const text = await readFile(path, 'utf8'); fingerprints[path] = hash(text);
  const parsed = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const declarations = names.map(name => {
    const node = parsed.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === name);
    assert.ok(node?.body, `Missing production helper ${name}`); return node.getText(parsed).replace(/^export\s+/, '');
  }).join('\n');
  const js = ts.transpileModule(declarations, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
  return Function(...Object.keys(globals), `${js}\nreturn {${names.join(',')}};`)(...Object.values(globals));
}
const { buildNameEvidenceContext } = await productionFunctions('packages/application/src/lightweight-catalog-service.ts',
  ['buildNameEvidenceContext', 'parseEncodedName'], { buildRecoveryContextV1: recover.buildRecoveryContextV1 });
const { buildSourceUnitRecoveryContext, catalogClassNames, roleFor } = await productionFunctions('packages/application/src/decompiler-session-service.ts',
  ['buildSourceUnitRecoveryContext', 'readLiteralInputs', 'recoveryModules', 'isRecoveryImport', 'isRecoveryExport', 'unsignedImmediate', 'throwIfAborted', 'catalogClassNames', 'functionRecordEntityId', 'roleFor'],
  { ...abc, ...recover, sourceUnitRecoverySeed });
const functionList = unit => unit.classes.flatMap(c => [c.constructor, ...c.methods]).concat(unit.functions, unit.internalFunctions);
const results = [], verified = new Map();
await mkdir(privateDirectory, { recursive: true });
for (const target of manifest.records) {
  const abcPath = join(abcDirectory, target.abc);
  if (!verified.has(abcPath)) {
    const h = createHash('sha256'); for await (const chunk of createReadStream(abcPath)) h.update(chunk);
    verified.set(abcPath, `sha256:${h.digest('hex')}`);
  }
  assert.equal(verified.get(abcPath), target.artifactId);
  const session = await abc.AbcRandomAccessSession.open(abcPath, { workerPath });
  try {
    const records = [];
    for (const recordEntityId of target.recordEntityIds)
      records.push(...(await session.readRecordCatalogPage({ recordEntityId })).records);
    assert.ok(records.length && records.every(r => r.name === target.moduleName));
    const seed = buildNameEvidenceContext(session.artifactId, records);
    const rawSnapshotId = sir.canonicalHash({ kind: 'd0-targeted-native-records', artifactId: session.artifactId, records });
    const catalogFor = context => buildSourceUnitCatalog({ artifactId: session.artifactId, rawSnapshotId,
      recoveryContextId: context.contextId, context,
      classes: records.map(r => ({ entityId: r.entityId, name: r.name, module: r.module })),
      functions: records.flatMap(r => r.methods.map(m => ({ entityId: m.entityId, entityKey: m.entityKey,
        classEntityId: m.recordEntityId, name: m.name, hasBody: m.hasBody, instructionCount: m.instructionCount,
        totalCodeBytes: m.totalCodeBytes, debug: m.debug }))) });
    const diagnostics = [];
    const context = await recoverCatalogContext(session, catalogFor(seed), seed, undefined, undefined, d => diagnostics.push(d));
    const catalog = catalogFor(context); assert.equal(catalog.units.length, 1);
    const unit = catalog.units[0], functions = functionList(unit);
    if (target.sourceUnitKey) assert.equal(unit.sourceUnitKey, target.sourceUnitKey);
    assert.deepEqual(functions.map(f => f.entityKey).sort(), target.expectedFunctions);
    const decompiler = new DecompilerSessionService();
    const input = { abcPath, catalog, sourceUnitKey: unit.sourceUnitKey, recoveryContext: context, randomAccessSession: session };
    const readable = await decompiler.decompileSourceUnit({ ...input, outputMode: 'readable-js' });
    const low = await decompiler.decompileSourceUnit(input);
    assert.equal(readable.syntax.status, 'valid'); assert.equal(readable.failures.length, 0);
    assert.deepEqual(readable.functions.map(f => f.rawFunctionEntityKey).sort(), target.expectedFunctions);
    assert.ok(readable.functions.every(f => f.status === 'emitted' && f.functionSpan));

    // Trace the SAME public Raw -> CFG -> SIR -> AST pipeline. Reconstruct its
    // private context with exact production helpers and assert identity parity.
    const header = await abc.readAbcHeader(abcPath), semantics = await abc.loadBytecodeSemanticsCatalogForVersion(header.versionText);
    assert.ok(semantics);
    const units = [], literalIds = new Set();
    const functionNames = new Map(functions.map(f => [f.originalEntityId, f.originalName]));
    const classNames = catalogClassNames(catalog);
    for (const f of functions) {
      const loaded = await session.readFunction(f.entityKey);
      for (const item of loaded.referencedLiteralArrays) literalIds.add(item.entityId);
      const parent = abc.createEntityKey({ artifactId: session.artifactId, formatNamespace: session.formatNamespace,
        entityKind: 'class', rawEntityId: f.originalRecordEntityId });
      const raw = abc.toRawSnapshotFunction(loaded.function, parent), cfg = abc.buildBytecodeCfg(raw);
      assert.deepEqual(abc.validateBytecodeCfg(cfg), []);
      const summary = context.functions.find(s => s.rawEntityKey === f.entityKey);
      const imported = sir.importRawCfgFunction(raw, cfg, semantics, { artifactId: session.artifactId, rawSnapshotId,
        bytecodeCfgSnapshotId: sir.canonicalHash({ kind: 'transient-source-unit-cfg', version: 1, rawSnapshotId, functionEntityKey: f.entityKey }),
        profileId: semantics.profileId, moduleName: unit.moduleName,
        role: summary?.role ?? roleFor(f),
        stringsByEntityId: new Map(loaded.referencedStrings.map(s => [s.entityId, s])),
        functionNamesByEntityId: functionNames, classNamesByEntityId: classNames });
      const program = sir.lowerSir(sir.buildSir(imported), semantics);
      units.push({ program, ast: sir.planLoweredSir(program) });
    }
    const fullContext = await buildSourceUnitRecoveryContext(session, catalog, unit, functions, units.map(u => u.program), literalIds, undefined, context);
    assert.equal(fullContext.contextId, readable.recoveryContextId, 'Audit pipeline must match production context');
    let consumedBindings;
    const replayed = generateReadableUnit(units, fullContext, unit, new Map(), 'semantic', facts => { consumedBindings = facts; });
    assert.equal(replayed.text, readable.text, 'Traced SIR must reproduce the actual production readable source');
    // Observe the facts actually consumed after naming and per-access placement.
    // A second analysis with different reserved names is not production evidence.
    assert.ok(consumedBindings, 'The audited panel must use semantic bindings, not a legacy fallback');
    const facts = consumedBindings;
    const trace = { context: fullContext, functions: units.flatMap(u => u.program.functions.map(fn => ({
      fn, ast: u.ast.functions.find(f => f.functionId === fn.functionId),
      origins: u.program.originSets,
      environment: facts.functions.get(fn.functionId)?.environment,
      // Map serialization stays explicit and limited to the current unit.
      reads: [...facts.functions.get(fn.functionId)?.reads ?? []],
      writes: [...facts.functions.get(fn.functionId)?.writes ?? []],
      initialization: [...facts.functions.get(fn.functionId)?.initialization.loads ?? []],
    }))), diagnostics: facts.diagnostics, cells: facts.cells };
    const prefixes = join(privateDirectory, target.label);
    await writeFile(prefixes + '.readable.js', readable.text);
    await writeFile(prefixes + '.low.js', low.text);
    await writeFile(prefixes + '.input.json', JSON.stringify({ unit, catalog, context, readable, low }));
    await writeFile(prefixes + '.trace.json', JSON.stringify(trace, (_k, v) => v instanceof Map ? [...v] : v instanceof Set ? [...v] : v));
    const record = { label: target.label, artifactId: target.artifactId, bytecodeVersion: header.versionText,
      sourceUnitKey: unit.sourceUnitKey, moduleName: unit.moduleName, recordEntityIds: unit.originalRecordEntityIds,
      moduleRecordEntityId: unit.moduleRecordEntityId, imports: unit.imports.length, exports: unit.exports.length,
      requests: fullContext.modules[0]?.moduleRequests?.length ?? 0,
      nativeRecordHash: hash(JSON.stringify(records)), catalogId: catalog.catalogId,
      recoveryContextId: readable.recoveryContextId, bindingsHash: hash(JSON.stringify(fullContext.modules)),
      classFacts: unit.classes.map(c => ({ constructorEntityKey: c.constructor.entityKey, baseClass: c.baseClass,
        members: c.methods.map(m => ({ entityKey: m.entityKey, memberKind: m.memberKind })) })),
      sourceHash: hash(readable.text), traceReplayMatchesProduction: true, metrics: readableMetrics(readable.text), coverage: readable.coverage,
      generation: readable.generation, historicalSeed: target.historicalSeed,
      diagnostics, functionEntities: readable.functions.map(f => ({ entityKey: f.rawFunctionEntityKey,
        status: f.status, hasBody: !!f.functionSpan, controlFlow: f.controlFlow })) };
    results.push(record);
    console.log(JSON.stringify({ label: target.label, functions: functions.length, imports: record.imports,
      temporaries: record.metrics.temporaryDeclarations, parity: true }));
  } finally { await session.close(); }
}
await writeFile(reportPath, JSON.stringify({ schemaVersion: 1, kind: 'recovery-d0-production-baseline',
  manifest: { path: manifestPath, sha256: hash(manifestBytes) }, productionHelpers: fingerprints,
  scope: { units: results.length, functions: results.reduce((n, r) => n + r.coverage.functions, 0), fullApplicationAnalysis: false },
  records: results }, null, 2) + '\n');
